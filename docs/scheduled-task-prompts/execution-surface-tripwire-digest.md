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

## TEENDO

A kimenet egyetlen sor: `execution-surface position=<N> hash=<16-hex> reason=<ok> at=<ido>`.

- Rendes kimenet (pozicio es hash van) -> kuldj EGY rovid Telegram uzenetet Petinek (reply
  tool, chat_id 7929620734, MarkdownV2, `Flotta:` projekt-taggel), ami idezi POZICIO-t es
  HASH-t szo szerint. Ez a napi "bizonyitek" sor, nem egy dontes -- csak atadod.
- `no chain yet` vagy nemzero kilepokod -> ez magaban is riasztas: a lanc hianyzik vagy serult.
  Jelezd Petinek KULON kiemelve, ne csak a rendes digest soraban.

Ne fuss le a fo mikrob session helyett kulon dispatch-csal, sajat onallo futtatas, nincs
kanban-kartya-kotes, nem kell hozza inter-agent uzenet.
