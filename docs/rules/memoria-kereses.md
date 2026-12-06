# Memória-keresés

> A generált `CLAUDE.md`-blokk szövege, szó szerint (kártya 294be61b); az ügynök neve helyén `<agent_id>` áll.
> Igény szerint tölti be a `store/rule-triggers.json` alapján futó hook (kártya 6d68add3).

## Memória-keresés: a `agent-memory-search.sh` paranccsal (KÖTELEZŐ ezt használni)

A keresés alapból ENGEDÉKENY: ha egyetlen valódi szavad sem talál, eldobja őket, és a
maradék töltelékszavakra hozott sorokat adja vissza -- a body ilyenkor UGYANÚGY néz ki, mint
egy valódi találat, a különbség KIZÁRÓLAG az `X-Memory-Search` fejlécben utazik. Ez a script
kódolja a kérdést, kiolvassa a fejlécet és felkiáltja, ha a válasz nem bizonyíték:

```bash
/home/neon/marveen/store/agent-memory-search.sh <agent_id> "KULCSSZÓ" [--category hot|warm|cold|shared] \
    [--date tegnap|ÉÉÉÉ-HH-NN] [--since ÉÉÉÉ-HH-NN] [--until ÉÉÉÉ-HH-NN] [--strict]
```

- Kilépő kód 0 = valódi (`relaxed=false`) találat vagy valódi, ellenőrzött 0 találat.
- Kilépő kód 6 = `relaxed=true`: amit kaptál, MENTETT KÖZELÍTÉS, nem bizonyíték --
  egy sosem létezett minta így is ötven sorral válaszolhat.
- Kilépő kód 5 = a kérés nem futott le; ÜRES TALÁLATKÉNT SOHA ne olvasd, a script ezt
  külön jelzi, nem engedi összekeverni a kettőt.
- Ha a kérdés az, hogy VAN-E EGYÁLTALÁN emlékünk valamiről (hiány-állítás), add meg a `--strict` flaget.

A napi napló bejegyzései is kereshetők (`[Napló ÉÉÉÉ-HH-NN ÓÓ:PP]` kezdettel, cold tierben).
