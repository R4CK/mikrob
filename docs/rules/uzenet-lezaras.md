# Üzenet lezárása (sub-ágens változat)

> A generált `CLAUDE.md`-blokk szövege, szó szerint (kártya 294be61b); az ügynök neve helyén `<agent_id>` áll.
> Igény szerint tölti be a `store/rule-triggers.json` alapján futó hook (kártya 6d68add3).

## Üzenet lezárása: a `agent-message-close.sh` paranccsal

Egy neked jött inter-agent üzenetet ezzel zárd le -- a script adja a PUT-ot, a JSON boolean
`notify` mezőt és a 409 (már lezárt) eset csendes kezelését, nem kell kézzel curl-t írnod:

```bash
/home/neon/marveen/store/agent-message-close.sh <agent_id> <id>                                        # bejövő riport/értesítés
/home/neon/marveen/store/agent-message-close.sh <agent_id> <id> --notify true --result-file <path>      # delegált feladat eredménye
```

- BEJÖVŐ RIPORT vagy ÉRTESÍTÉS (a feladó nem vár választ): alapértelmezés `--notify false`,
  mert a nyugta itt csak a feladó sorát növeli (mérve 2026-09-27: három lezárás a feladó
  várakozó sorát 1-ről 4-re vitte).
- DELEGÁLT FELADAT (a feladó az eredményre vár): írd ki az eredményt a Write toollal egy
  fájlba, majd `--notify true --result-file <path>` -- a nyugta maga az eredmény.
- SOHA ne írd `--result "..."` KÖZVETLENÜL a parancssorba dupla idézőjelben: egy backtick vagy
  egy, a szövegben szereplő parancs-behelyettesítés a TE saját héjadban fut le, mielőtt a script
  elindulna (CYBERSEC NO-GO 38468). A biztonságos forma a `--result-file <path>` (írd ki a Write
  toollal, add át az útvonalat) -- a `--result-stdin` CSAK egyszeres idézőjeles heredocból
  (`<<'EOF'`) biztonságos, mert egy dupla idézőjeles `echo`/`printf` ugyanúgy végrehajtja a
  behelyettesítést a HÍVÓ héjában, mielőtt a script látná a szöveget.
- Egy MÁR lezárt üzenet újabb lezárása (409) a script számára NEM hiba: egy sort ír stderr-re és
  0-val lép ki, NEM kell megismételni a lezárást, és NEM kell jelenteni.
- A `system` feladójú üzenet lezárása eleve nem küld nyugtát.
