<!-- Card 08f024cd. This file is NOT read by the schedule runner on its own -- it is the exact
     prompt text MikroB registers via POST /api/schedules (see the payload in the card REVIEW).
     Kept here, version-controlled, so the registered prompt has a reviewable source, same
     reasoning as every other operational script in store/. -->
Futtasd le: python3 /home/neon/marveen/store/execution-surface-tripwire.py --check

MIERT FUT EZ (kartya 08f024cd, RedHat 8eca67f0 mitigacio #3). Minden ugynok es a dashboard egy
kozos UID-n fut: egy eltereitett ugynok kozvetlenul irhatna bármely hook-ot, a settings.json-t,
egy skillt, a dist/-et, egy store/*.sh scriptet vagy egy .git/hooks bejegyzest. Ez a check ONLY
EVER COMPARES a jelenlegi allapotot az utolso rogzitett bazisvonalhoz -- SOHA nem lepteti elore
magat, csak a --rebaseline (ami kizarolag a sikeres marveen-land.sh push es a sikeres update.sh
vegen fut, automatikusan).

## A DONTEST A SCRIPT HOZZA

Az utolso sor egy verdikt, ugyanaz a konvencio mint a vendored-skill-integrity-heartbeat-nel:

- `ALERT:no changed=0` -> MARADJ CSENDBEN. Ne irj Telegramra. Ez a rutin eset.
- `ALERT:yes changed=N` -> kuldj EGY rovid Telegram uzenetet Petinek (reply tool, chat_id
  7929620734, MarkdownV2, `Flotta:` projekt-taggel). A kimenet UNEXPECTED CHANGE blokkja
  felsorolja az erintett fajlokat (missing/added/changed) -- idezd az elso 3-5-ot.
- `ALERT:yes unverifiable=1` -> ez azt jelenti, meg nincs lanc (elso futas, vagy valaki
  torolte a store/.execution-surface-chain.jsonl-t). Jelezd Petinek, es futtasd le egyszer:
  `python3 /home/neon/marveen/store/execution-surface-tripwire.py --rebaseline --reason "manual bootstrap"`
  -- ez egy DONTES (uj bazisvonal elfogadasa), ne tedd meg a jelzes elott.
- `ALERT:yes chain-tamper=1` (kimenet: `CHAIN INTEGRITY FAILURE: link at position <N> ...`) ->
  2. kor uj esete (CYBERSEC NO-GO 43516 F-2 javitasa): a LANC MAGA serult/manipulalt, nem csak
  a jelenlegi allapot ter el a bazisvonaltol. Ez SULYOSABB mint egy sima `changed=N` -- idezd a
  TELJES CHAIN INTEGRITY sort, es jelezd Petinek KULON kiemelve.
- NINCS `ALERT:` sor a kimenetben -> kezeld ugyanugy mint egy `ALERT:yes`-t (crashed eset).

Ne fuss le a fo mikrob session helyett kulon dispatch-csal, ez sajat onallo futtatas, nincs
kanban-kartya-kotes, nem kell hozza inter-agent uzenet.
