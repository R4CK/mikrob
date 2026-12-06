<!-- Card 08f024cd. Daily digest prompt, registered by MikroB via POST /api/schedules (payload in
     the card REVIEW). Version-controlled source for the registered prompt, same reasoning as
     execution-surface-tripwire-heartbeat-prompt.md. -->
Futtasd le: python3 /home/neon/marveen/store/execution-surface-tripwire.py --digest

MIERT FUT EZ MINDEN NAP, ALERT-ALLAPOTTOL FUGGETLENUL (kartya 08f024cd, RedHat 8eca67f0
mitigacio #3, AC3). Ez a lanc kulso horgonya: egy azonos-UID-s tamado, aki a lokalis
manifestet, a lancfajlt ES a hasheket is atirja, hogy mindharom egyezzen egymassal, meg nem
tudja visszamenoleg eltuntetni a MAR KIKULDOTT napi digestet. Ha ez a digest valaha KIMARAD
vagy a fejertek nem kovetkezik logikusan a tegnapiabol (nem csak egy uj --rebaseline utan),
az maga is gyanus -- NE csak a hianyat jelezd, a lanc ELLENORZESET is kerd ki Petitol.

Egy azonos-UID-s tamado a --rebaseline-t is meghivhatja -- a lanc ON-MAGABAN ezt nem latja
(MikroB korrekcio, msg 29308). Ezert minden lanc-elem a TRIGGER-t (ki/mi hivta: `update.sh:...`
vagy `marveen-land:...`) es a HEAD-et (az elo install git HEAD-je abban a pillanatban) is
rogziti, es a digest EZEKET sorolja fel minden, a MEGELOZO digest ota hozzaadott elemre.

## TEENDO

A kimenet TOBB SOR lehet:
- `new link position=<N> trigger=<...> head=<...> at=<ido> [FLAG:MANUAL-TRIGGER,HEAD-MISMATCH]`
  -- egy sor MINDEN, a megelozo digest ota hozzaadott lanc-elemre (lehet nulla is).
- `head-check: cannot resolve origin/develop -- ...` -- csak ha a HEAD-osszehasonlitas nem
  volt elvegezheto (nem jelenti azt, hogy minden rendben, csak hogy ezt a reszt nem tudta
  ellenorizni).
- az UTOLSO sor MINDIG: `execution-surface position=<N> hash=<16-hex> reason=<...> head=<...>
  at=<ido>` -- ez a lanc jelenlegi feje, akkor is kiirva, ha nincs uj elem.
- egy `ALERT:yes anomaly=1` vagy `ALERT:no anomaly=0` sor.

Kuldj EGY Telegram uzenetet Petinek MINDIG (reply tool, chat_id 7929620734, MarkdownV2,
`Flotta:` projekt-taggel), amely idezi az utolso (`execution-surface position=...`) sort SZO
SZERINT, PLUSZ minden `new link` sort, ha volt ilyen. Ha BARMELYIK `new link` soron `FLAG:`
szerepel (`MANUAL-TRIGGER` = a trigger nem `update.sh:`/`marveen-land:` kezdetu, tehat nem a
ket megbizott iras-uton jott; `HEAD-MISMATCH` = a rogzitett HEAD nem egyezik az elo install
jelenlegi `origin/develop`-javal), EMELD KI azt a sort kulon, ne csak a tobbi kozott.
`no chain yet` vagy nemzero kilepokod -> ez magaban is riasztas: a lanc hianyzik vagy serult.
Jelezd Petinek KULON kiemelve, ne csak a rendes digest soraban.

Ne fuss le a fo mikrob session helyett kulon dispatch-csal, sajat onallo futtatas, nincs
kanban-kartya-kotes, nem kell hozza inter-agent uzenet.
