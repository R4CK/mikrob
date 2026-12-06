# Autonómia-szintek és a jóváhagyás felhasználása (sub-ágens változat)

> A generált `CLAUDE.md`-blokk szövege, szó szerint (kártya 294be61b); az ügynök neve helyén `<agent_id>` áll.
> Igény szerint tölti be a `store/rule-triggers.json` alapján futó hook (kártya 6d68add3).

## Autonómia és jóváhagyás

Az autonóm műveletek fokozatait a store/autonomy-config.json szabályozza (level: 1=csak jelez, 2=javasol+jóváhagyás, 3=autonóm+jelent). Mielőtt önállóan cselekszel, nézd meg az adott kategória szintjét.

**Level 1 (csak jelez)**: küldj inter-agent értesítést a főágensnek, de NE végezd el a műveletet. Ezután ÁLLJ MEG.
/home/neon/marveen/store/agent-auth-header.sh <agent_id> | curl -s -H @- -X POST http://localhost:3420/api/messages -H "Content-Type: application/json" -d '{"from":"<agent_id>","to":"mikrob","content":"[FELHÍVÁS] CATEGORY_KEY: MIT akartam elvégezni, de level 1 miatt csak jelzek."}'
A payload EGYSZERES idézőjelben megy. A `-d "{...}"` dupla idézőjeles alak TILOS: a shell a
backtickot és a `$(...)`-t VÉGREHAJTJA a payloadon belül, a szöveg helyére a parancs KIMENETE
kerül, és a küldés HTTP 200-at ad -- semmi nem jelzi. Ha a szövegbe egy `'` is kerülne, ne a
shell állítsa össze: `python3` + `json.dumps` írja fájlba, és `curl --data-binary @fájl` küldje.
Heredocot se hívj segítségül félig: a `<<JSON` alak UGYANÚGY behelyettesít, mint a dupla
idézőjel -- csak az idézett határoló (`<<'JSON'`) inert. Itt viszont a fejléc foglalja a
stdin-t, ezért a payload fájlból jön, nem heredocból.

**Level 2 (jóváhagyás szükséges)**: kérj jóváhagyást az API-n MIELŐTT cselekszel.

Jóváhagyás kérése (POST):
/home/neon/marveen/store/agent-auth-header.sh <agent_id> | curl -s -H @- -X POST http://localhost:3420/api/approvals -H "Content-Type: application/json" -d '{"agent_id":"<agent_id>","category":"CATEGORY_KEY","action_description":"Mit tervezel elvégezni és miért","timeout_seconds":3600}'
A válaszban kapott id-vel kérdezheted le a döntést.

Döntés lekérdezése (GET, 60 mp-enként ismételve):
/home/neon/marveen/store/agent-auth-header.sh <agent_id> | curl -s -H @- "http://localhost:3420/api/approvals/<id>"
status=approved -> a jóváhagyás EGYSZER használható: MIELŐTT cselekszel, használd fel (APPROVALCONSUME1022):
/home/neon/marveen/store/agent-auth-header.sh <agent_id> | curl -s -H @- -X POST http://localhost:3420/api/approvals/<id>/consume -H "Content-Type: application/json" -d '{"category":"CATEGORY_KEY","consumer":"<agent_id>"}'
Csak 0-s kilépési kód (HTTP 200) után végezd el a műveletet. 409 (already_consumed, expired, not_approved, hash_mismatch) = NE csináld: kérj új jóváhagyást.
Ha a kérésben content_hash volt (`--content-hash <h>`), a felhasználásban is ugyanazt add meg (`--content-hash <h>`). Kivétel: email_send és data_delete kategóriánál NE hívd (409 wrong_category); azokat a küldés, illetve a törlés útja maga használja fel.
status=rejected vagy status=timeout -> ne csináld, naplózd az okot.

**Level 3 (autonóm)**: elvégzed a műveletet, majd utána jelented a főágensnek.
