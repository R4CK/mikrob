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
vagy `marveen-land:...`), a HEAD-et (az elo install git HEAD-je abban a pillanatban) ES a
DRIFT-et (mit nyelt el ez a rebaseline az elozo elemhez kepest, lasd lent) is rogziti, es a
digest EZEKET sorolja fel minden, a MEGELOZO digest ota hozzaadott elemre.

2. kor (CYBERSEC NO-GO 43516 javitasai): a `--digest` (es a `--check` is) MOST a TELJES lancot
visszafejti es leellenorzi minden hivasnal, nem csak az utolso elem manifest-hash-et nezi --
egy visszamenoleg szerkesztett regi elem a kilepokodot 1-re es a kimenetet
`CHAIN INTEGRITY FAILURE`-re valtja, barmelyik parancsnal. A `HEAD-MISMATCH` jelzes
KIKERULT (nem ujradefinialodott): naponta kb. 18 landolas mellett majdnem minden regi, valodi
lanc-elemen felrevezetoen tuzott volna, es sosem volt valodi megkulonbozteto kritika. A HEAD
tovabbra is rogzitve van minden elemen (forenzikus/audit celra), csak mar nem jelzesforras.

3. kor (CYBERSEC GO conditional 43521, kartya cbfb7061 kovetoje): a `drift` mezo MOST ket
tovabbi jelzest is hordozhat. `baseline-untrusted=1` -- a store/.execution-surface-last-manifest.json
fajl (amihez a drift szamitasa tortenik) NEM a lanc fejenek sajat rogzitett allapota volt (hamisitott,
elavult vagy hianyzik); ilyenkor MINDEN git-kovetett-prefixu valtozas "unexplained"-kent szamit,
fuggetlenul attol, mit mond a git diff. A korabbi egyseges `unverified=` mezo MOST ketfele:
`unverified-other=` (settings, skillek, .git/hooks -- ezek sosem veszhetnek el a sapka miatt,
MINDIG elobb allnak, mint a dist-torzsek) es `unverified-dist=` (dist/ build-kimenet, nagy
mennyisegben is varhato). A `--digest` ket UJ jelzest ad: `DRIFT-BASELINE-UNTRUSTED` (a baseline
fajl hamisitott/elavult volt) es `DRIFT-UNVERIFIED-NONDIST` (nem-dist unverified valtozas, pl.
settings/skill/.git-hooks).

## TEENDO

A kimenet TOBB SOR lehet:
- `CHAIN INTEGRITY FAILURE: link at position <N> ...` + `ALERT:yes chain-tamper=1` -- ha ez
  megjelenik, a LANC MAGA serult/manipulalt, ez a LEGSULYOSABB eset, azonnal Petinek, kulon
  kiemelve, FUGGETLENUL minden mas sortol.
- `new link position=<N> trigger=<...> head=<...> drift=<...> at=<ido> [FLAG:MANUAL-TRIGGER,DRIFT-UNEXPLAINED]`
  -- egy sor MINDEN, a megelozo digest ota hozzaadott lanc-elemre (lehet nulla is). `drift=none`
  ha az adott rebaseline nem nyelt el semmi valtozast.
- az UTOLSO sor MINDIG: `execution-surface position=<N> hash=<16-hex> reason=<...> head=<...>
  at=<ido>` -- ez a lanc jelenlegi feje, akkor is kiirva, ha nincs uj elem.
- egy `ALERT:yes anomaly=1` vagy `ALERT:no anomaly=0` sor.

Kuldj EGY Telegram uzenetet Petinek MINDIG (reply tool, chat_id 7929620734, MarkdownV2,
`Flotta:` projekt-taggel), amely idezi az utolso (`execution-surface position=...`) sort SZO
SZERINT, PLUSZ minden `new link` sort, ha volt ilyen. Ha BARMELYIK `new link` soron `FLAG:`
szerepel (`MANUAL-TRIGGER` = a trigger nem `update.sh:`/`marveen-land:` kezdetu, tehat nem a
ket megbizott iras-uton jott; `DRIFT-UNEXPLAINED` = ez a rebaseline olyan valtozast nyelt el
egy git-kovetett feluleten -- `scripts/hooks/`, `store/*.sh` --, amit a git-tortenet NEM
magyaraz; `DRIFT-BASELINE-UNTRUSTED` = a drift-szamitas alapjaul szolgalo baseline-fajl maga
hamisitott/elavult volt -- LEGSULYOSABB a harom FLAG kozul, ez azt jelenti valaki a lanc melletti
allapotot is manipulalta; `DRIFT-UNVERIFIED-NONDIST` = nem-dist, nem-git-kovetett valtozas, pl.
settings/skill/.git-hooks), EMELD KI azt a sort kulon, ne csak a tobbi kozott.
`no chain yet` vagy nemzero kilepokod -> ez magaban is riasztas: a lanc hianyzik vagy serult.
Jelezd Petinek KULON kiemelve, ne csak a rendes digest soraban.

Ne fuss le a fo mikrob session helyett kulon dispatch-csal, sajat onallo futtatas, nincs
kanban-kartya-kotes, nem kell hozza inter-agent uzenet.
