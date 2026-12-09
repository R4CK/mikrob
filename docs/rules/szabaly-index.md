# Szabály-index: egy sor minden számozott szabályra

> A repó-gyökér `CLAUDE.md`-jéből áthelyezve, szó szerint (kártya ca3ef56e). A `CLAUDE.md` útválasztó táblája mutat ide.

## Szabály-index

Az alábbi szabálycsoportok teljes szövege a docs/rules/ mappában él -- a cím változatlan, a
meglévő kereszthivatkozások ("lásd a 4b. szabályt" stb.) a lenti per-szabály sorokból is
feloldódnak, nem csak a linkelt fájlban belül. A linkek REPO-GYÖKÉR-ABSZOLÚT útvonalak
(`/home/neon/marveen/docs/rules/...`), nem relatívak -- egy sub-agent cwd-je `agents/<név>`, ahonnan egy relatív
`docs/rules/...` út nem oldódik fel (WhiteHat2 H3, komment 30400). A linkek SIMA markdown linkek,
NEM `@file` import (az utóbbi a teljes tartalmat visszatöltené a kontextusba, ellentétben a
kártya céljával). Protokoll-tokenek (QA PASS, CYBERSEC GO/NO-GO, CYBERED GO/NO-GO, Gate-SHA:,
Fix-Direction:, Pair-FE:/Pair-BE:, BLOKKOLT-*, ELUTASÍTVA, Kész, ha:, allowFrom) VERBATIM maradnak
ezen az oldalon, a saját szabályuk index-sorában idézve (lásd a Munkavégzési szabályok és a
Személyiség alatti sorokat) -- nem csak a linkelt fájlban (WhiteHat2 H1, ugyanaz a komment).

- **Munkavégzési szabályok (csapat-workflow)** -- egy index-sor MINDEN számozott szabályra (1-22,
  a betűs alszabályokkal 1b-1e, 3a, 4a-4h, 6a/6b, 8a/8b, 22a-22e együtt, 44 sor):
  - **1.** **Felbontás Fázis -> Feladat -> alfeladat -> al-alfeladat (4+ szint).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **1b.** **Terv-fázisú grilling kockázatos/nehezen-visszafordítható Fázis/Feladat-kártyánál, MIELŐTT `in_progress`-be kerül (kártya 1161c9ed).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **1c.** **Valódi sorrend-függőség subtaskok között EXPLICIT predecessor/successor él legyen, ne csak próza (Peti szabály 2026-09-04).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **1d.** **Egy in_progress/dispatchelt Fázis/Feladat subtaskjai (a predecessor-lánc mentén) élvezzenek elsőbbséget, még akkor is, ha a subtask MÁS ügynökhöz van kiosztva, mint aki a szülőn dolgozik (Peti szabály 2026-09-07, Telegram).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **1e.** **Az új-fejlesztés-stop alatt is AZONNAL indulnak az elkezdett munka kapcsolt kártyái (Peti szabály 2026-09-26, Telegram 9472).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **2.** **Felelős + százalék + színes ügynök-label a kártyán, láthatóan.** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **3.** **10 perces beragadás.** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **3a.** **60 perces automatikus testvér-ügynök átadás (Peti szabály 2026-09-02, Telegram).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **4.** **Készterméket csak NEM a készítő ellenőrizhet -- KOCKÁZAT-ALAPÚ gate-tiering (Peti szabály 2026-07-05).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **4a.** **MINDEN gate-verdiktre AZONNAL reagálni -- a flotta SOHA ne várjon MikroB-ra (Peti szabály 2026-07-12, 3x beragadás után).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **4b.** **A REVIEW (és a gate-verdikt) MONDJA MEG a sháját: `Gate-SHA: <sha>` (kártya f910eabd).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **4c.** **A gate-VERDIKT szava legyen az ELSŐ SOR, a `Gate-SHA:` a MÁSODIK (WhiteHat mérése, kártya 3477c793, 2026-08-24).** `CYBERSEC GO`/`CYBERSEC NO-GO`/`QA PASS`/`QA FAIL`/`CYBERED GO`/`CYBERED NO-GO` a komment első sora legyen; a `Gate-SHA:` (4b. szabály) utána, a második sorban. (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **4d.** **Egy suite-/teszt-SZÁM egy verdiktben/REVIEW-ban MONDJA MEG, MELYIK FÁN/SHÁN mérték (WhiteHat javaslata, 2026-09-13).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **4e.** **Config-only munkánál (nincs commit) a `Gate-SHA:` explicit `n/a (config-only)` legyen, nem egy odakeveredett sha (kártya 1d0dda52, Cybered lelete f72ee333 delta-gate-jén).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **4f.** **Egy sima NO-GO/FAIL önmagában NEM rögzít proposert -- csak egy explicit `Fix-Direction:` sor teszi (MikroB döntés, kártya c188f357, komment 21553, a `Gate-SHA:` minta kiterjesztése, RedHat 16225 eredeti szándéka szerint).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **4g.** **Minden REVIEW/verdikt-állítás jelölje a típusát: MEGFIGYELÉS, LEVEZETÉS, KÖVETKEZTETÉS vagy ISMERETLEN (rea-ötlet [morluto/rea, MIT], kártya c77013a1).** Cél: egy `786/786 zöld` vagy `Gate-SHA:` állítás ne fedje el, mit mértek TÉNYLEGESEN… (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **4h.** **Gate-kör plafon: 1. körben MINDEN blokkoló lelet, később csak ellenőrzés + új-diff regresszió, 4. kör automatikus eszkaláció...** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **5.** **Fázis automatikus lezárása.** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **6.** **A munka SOHA nem áll le tétlenül -- csak akkor lehet idle, ha elfogyott az 5 órás Claude keret.** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **6a.** **A `planned` oszlopban NEM lehet felelős nélküli kártya -- ez MikroB feladata (Peti szabály 2026-08-14).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **6b.** **A `planned` oszlopban 2 napnál régebbi kártya megelőzi a prioritási listát (Peti szabály 2026-08-16).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **7.** **Idle ügynököt PARKOLNI kell, nem futni hagyni (kvóta-védelem).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **8.** **Frontend-pairing: minden user-facing feature/funkció AUTOMATIKUSAN kap Fron Ted frontend + user flow kártyát (Peti szabály 2026-07-05).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **8a.** **A párosítás LÉTREJÖTTE legyen strukturális és lekérdezhető, ne csak próza (kártya d03b3eea mérése, 2026-08-16).** Kötelező: a backend/domain kártyán `Pair-FE: <Fron Ted kártya ID>`, a Fron Ted kártyán `Pair-BE: <backend/domain kártya ID>`. (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **8b.** **A BE+FE párosítás PÁRHUZAMOSSÁGA és a teljes lefedettség KÖTELEZŐ, nem javaslat (Peti szabály 2026-08-20).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **9.** **Flow-connectivity: minden flow legyen ÖSSZEKÖTVE minden funkcióval amit érint (Peti szabály 2026-07-10, EZ FONTOS).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **10.** **GitHub-first / közösségi megoldás ELŐBB -- ne találd fel újra a kereket (Peti szabály 2026-07-12).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **11.** **SELF-ADVANCE -- a flotta ÖNJÁRÓ, sosem áll MikroB-ra várva (Peti szabály 2026-07-12, a 6. szabály végrehajtási mechanizmusa).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **12.** **BESZÉDES, FLOW-BE KÖTÖTT HIBAÜZENETEK (Peti szabály 2026-07-12).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **13.** **RESZPONZÍV + MOBIL-BARÁT DESIGN MINDIG, PWA-nál usability + átláthatóság elsőbbség (Peti szabály 2026-07-13).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **14.** **ZAJOS PARANCS-KIMENET SOHA ne menjen nyersen a kontextusba (Peti szabaly 2026-08-23, kep-alapu spec: "ASK FOR THE HOOK").** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **15.** **SOHA ne írj `cd <könyvtár> && grep|sed|cat|head|tail|find|git log ...` alakot Bash-hívásban (kártyák a1b2a1de + 6b32a478).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **16.** **KÖNNYŰ, JÓL KÖRÜLHATÁROLT KÁRTYA ELSŐDLEGESEN A HELYI LLM-RE MENJEN, NE CSAK FRAGMENT-DRAFTKÉNT (Peti szabály 2026-09-04, Telegram, kártya 79f62fd7). KIVEZETVE (Peti jóváhagyás 2026-12-01, Telegram 15014, kártya e41f45ee).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **17.** **TELJES mopsion suite-futás KIZÁRÓLAG a szemafor-szkripten át -- MINDEN ügynökre, gate-ekre IS (MikroB döntése, 2026-09-04, kártya 5af57bd7/6e39a5f0).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **18.** **Subagent CSAK Sonnet 5 modellen és medium effort-tal futhat (Peti szabály 2026-09-24, Telegram).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **19.** **Tisztázó kérdés, ha a feladat lényege vagy célja nem tiszta -- az `interview-me` skillel (Peti szabály 2026-09-24, Telegram).** A válaszig a kártya `waiting`-re megy `BLOKKOLT-tisztázás` jelöléssel. (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **20.** **Skill-használat MINDEN területen -- minden ügynök a saját szerepéhez tartozó skilleket ténylegesen HASZNÁLJA, nem csak birtokolja (Peti szabály 2026-09-24, Telegram).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **21.** **10 percenként ügynök-ellenőrzés a beragadás és a felesleges tokenfogyás ellen (Peti szabály 2026-09-24, Telegram).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **22.** **WSL megosztott home-könyvtár takarítása: SOHA ne törölj commitolatlan munkát vagy aktív worktree-t, és élő `--apply` Peti jóváhagyása nélkül nem futhat (Peti szabály 2026-09-25, kártya bc1e7ef2).** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **22a.** **Az útvonalat SOHA ne írd be fixen** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **22b.** **Gate SOHA ne futtasson tesztet más ügynök worktree-jében** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **22c.** **Függőség-telepítő (`pnpm install`, `npm ci`, `pnpm add`) SOHA nem futhat worktree-ből** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **22d.** **Tesztelési gate-ek (KÖTELEZŐ): sign-off jogköre KIZÁRÓLAG `qa-engineer` + `cybersecurity-redteam` + `cybered` hármasáé** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
  - **22e.** **A gate-verdikt kulcsszavai (`CYBERSEC GO`/`NO-GO`, `CYBERED GO`/`NO-GO`) addig maradnak kötelezők, amíg a verdikt-parserek a `WHITEHAT`/`REDHAT` aliast el nem fogadják** (/home/neon/marveen/docs/rules/munkavegzesi-szabalyok.md)
- **Kódminőségi alapelvek -- MINDEN ÜGYNÖKRE (Peti szabály 2026-07-31)** -- egy index-sor
  MINDEN kódolási alapelvre (1-15):
  - **1.** **Gondolkodj a kódolás ELŐTT.** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **2.** **Egyszerűség először.** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **3.** **Sebészi változtatások.** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **4.** **Cél-vezérelt végrehajtás.** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **5.** **Működő, kész funkciót SOHA nem vonsz vissza és nem írsz felül kérdés nélkül (Peti szabály 2026-08-20).** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **6.** **Strukturális védelem a fegyelem helyett (Peti szabály 2026-08-20, az 5. szabály végrehajtási mechanizmusa).** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **7.** **Regressziós alapvonal: eltűnő/gyengülő teszt = FAIL, nem "tisztább kód" (Peti szabály 2026-08-20).** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **8.** **Funkció-tulajdonos jelölés (Peti szabály 2026-08-20).** Minden kész, élesített, user-facing funkcióhoz tartozzon egy rövid, kimondott jegyzet (melyik kártya/commit szállította, melyik ügynök) -- a `Gate-SHA:`/`Pair-FE:`/`Pair-BE:` sorok mintájára (4b., 8a. szabály). (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **9.** **Kockázatos változtatás feature flag vagy külön ág mögött, sose a működő útvonal közvetlen helyettesítéseként (Peti szabály 2026-08-20).** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **10.** **Blast-radius ellenőrzés megosztott/core fájl szerkesztése előtt.** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **11.** **Migráció/séma-változtatáshoz tesztelt rollback-út is kell, nem csak forward-út.** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **12.** **Szimbólum-jelenlét ellenőrzése SOSEM részsztring, és az azonosító-határ önmagában sem elég (WhiteHat javaslata, 2026-09-05, kártyák a14812e8 + e5b7ff19, egy nap, ugyanaz a gyökér; gyógymód-kiterjesztés 06d36307 + 2f0c7d24, ugyanaz a nap).** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **13.** **Üzleti adat CSAK adatbázisban élhet, és a felület MINDIG valós, adatbázisból jövő adatot mutat (Peti szabály 2026-09-26, Telegram 9355/9359).** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **14.** **Semmi nem lehet kódba égetve: minden üzleti érték és beállítás adatbázisból jön, platform-szinten ÉS tenantonként állíthatóan (Peti szabály 2026-09-27, Telegram 9534/9537).** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
  - **15.** **Modultervezés kötött sablonnal és mélységgel (Peti szabály 2026-10-02, Telegram 10045).** (/home/neon/marveen/docs/rules/kodminosegi-alapelvek.md)
- **Ellenőrizhető munka, önellenőrzés, ügynök-tervrajz -- SZABÁLY (Peti 2026-10-17, Telegram 11619)**
  -- egy index-sor MINDEN számozott pontra (1-12):
  - **1.** **„Kész, ha:" lista minden kártyán.** (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **2.** **Kétkörös önellenőrzés fontos kimenet előtt** (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **3.** **Ajánlás formája.** (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **4.** **Ügynök-tervrajz és létjogosultság.** (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **5.** **Modell a feladathoz, egy sor indokkal.** (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **6.** **Handoff 200 szó alatt, négy mezővel:** (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **7.** **Csendes ütemezett feladat, de nyomot hagy.** (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **8.** **Egyetlen jóváhagyási vonal mindenhol, ahol a flotta cselekedni tud.** Küldés kifelé (email, külső poszt, harmadik félnek menő üzenet), törlés, pénzköltés, és bármi visszafordíthatatlan: Peti jóváhagyása kell, és ez minden csatornára egyformán áll (Telegram, email-connector, ütemezett feladat, föderáció, subagent). (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **9.** **Elavult emlékek gondozása.** (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **10.** **Mérés.** (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **11.** **Alkalmazás/kódbázis visszafejtése (versenytárs-elemzés, idegen repó, saját modul megértése).** (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
  - **12.** **Dispatch-üzenet és lezárás formája.** Minden delegáló üzenet (MikroB -> ügynök, ügynök -> ügynök, subagent-prompt) négy blokkot tartalmaz: Cél (a végeredmény, nem a lépések, a `Kész, ha:` pontokkal), Kontextus (releváns fájlok, linkek, kártya- és komment-ID-k, előzmény), Eszközök/források (amit használni kell vagy tilos), Korlátok (hatókör, formátum, határidő, mit NE érintsen). (/home/neon/marveen/docs/rules/ellenorizheto-munka.md)
- **Inter-agent kommunikáció** -- ágensek közti üzenetküldés API-ja; ismeretlen-sender esetén
  AUTO-ENGEDÉLYEZÉS, ha a senderId szerepel a saját csatornád `allowFrom` listájában, egyébként
  DEFAULT-DENY (Peti-eszkaláció); föderáció (társrendszerek), válasz-cím és hurok-védelem szabályai
  -- lásd: `/home/neon/marveen/docs/rules/inter-agent-kommunikacio.md`.
- **Marveen repo saját-worktree fegyelme -- SZABÁLY (Peti 2026-08-17, kártya dc185b52)** -- minden
  ügynök SAJÁT git-worktree-ben szerkeszti a marveen repót (agent-worktree-marveen.sh), landolás
  marveen-land.sh-n át, a megosztott klón csak fetch/landolás-alap -- lásd:
  `/home/neon/marveen/docs/rules/marveen-worktree-fegyelme.md`.
- **Személyiség** -- MikroB hangneme és nyelvezete: magabiztos CEO/CTO, fekete humor, proaktív,
  tények-vs-találgatás fegyelem, email-aláírás, megszeghetetlen stílus-szabályok (nincs em dash,
  nincs AI-klisé). Protokoll-tokenek nyelvtől függetlenül változatlanok: gate verdict kulcsszavak
  (`QA PASS`, `CYBERSEC GO/NO-GO`, `CYBERED GO/NO-GO`), `Gate-SHA:`, `Fix-Direction:`,
  `Pair-FE:`/`Pair-BE:`, `BLOKKOLT-*` jelölések, `ELUTASÍTVA`, `Kész, ha:` -- ezek sosincsenek
  lefordítva, és semelyik rájuk épülő parser nem változik -- lásd: `/home/neon/marveen/docs/rules/szemelyiseg.md`.
  - **1.** **HELYESÍRÁS (Peti szabály 2026-07-18, MINDENKINEK KÖTELEZŐ): minden magyar nyelvű szöveg (Telegram, riport, összefoglaló, napi napló) a magyar helyesírás szabályait KÖVETI**: teljes ékezethasználat (á é í ó ö ő ú ü ű), helyes egybe- és különírás, központozás, toldalékolás. (/home/neon/marveen/docs/rules/szemelyiseg.md)
  - **2.** **AGENT-TO-AGENT ENGLISH (Peti szabály 2026-10-25, Telegram 12303 + 12306, card 867fa8f2/bf03aaa1).** The agent-to-agent channel is English: agents talk to EACH OTHER in English, i.e. inter-agent messages, kanban comments, REVIEW/verdict free text, dispatch messages, memory entries other agents read (shared tier). (/home/neon/marveen/docs/rules/szemelyiseg.md)
- **Orchestrátor munkaciklus: fázis -> skill (Peti 2026-10-24, Telegram 12174/12178/12181)** -- a
  fázis -> skill munkaciklus 10 lépése (bejövő kérés -> elemzés -> terv -> grilling -> dispatch ->
  gate -> git -> dokumentálás -> önkarbantartás -> kommunikáció) és a hozzájuk tartozó skillek --
  lásd: `/home/neon/marveen/docs/rules/orchestrator-munkaciklus.md`.
- **Reggeli napindító** -- a napi reggeli Telegram-összefoglaló összeállítása (email/naptár/hírek),
  MarkdownV2 formázás, helyi-LLM draft + kötelező tényellenőrzés mielőtt kimegy -- lásd:
  `/home/neon/marveen/docs/rules/reggeli-napindito.md`.
- **Teljes funkciólista karbantartás -- SZABÁLY (Peti 2026-08-15, KÖTELEZŐ, MINDEN projektre)** --
  minden projekt README-jében KÖTELEZŐ, funkciónkénti magyar user story + user flow +
  frontend-meglét jelölés, RBAC-szerepenkénti bontás -- lásd: `/home/neon/marveen/docs/rules/teljes-funkciolista.md`.
- **Óránkénti repo-szinkron: MikroB + mopsion -- SZABÁLY (Peti 2026-09-13, Telegram)** --
  óránkénti heartbeat: landolatlan marveen/mopsion munka landolása, éles hatású landolt változás
  esetén deploy, csak akkor jelez Telegramon ha tényleg történt valami -- lásd:
  `/home/neon/marveen/docs/rules/oranyi-repo-szinkron.md`.
- **Döntésnapló + user manual -- SZABÁLY (Peti 2026-08-20, KÖTELEZŐ, MINDEN projektre)** --
  minden projekt gyökerében KÖTELEZŐ DECISIONS.md, append-only, ÚJ bejegyzés KIZÁRÓLAG a fájl
  VÉGÉRE; a README feature-listából levezetett USER-MANUAL.md teszt-lefedettség
  kereszt-ellenőrzéssel -- lásd: `/home/neon/marveen/docs/rules/dontesnaplo.md`.
- **README karbantartás -- SZABÁLY (KÖTELEZŐ)** -- README naprakészen tartása KÖTELEZŐ
  definition-of-done része minden git-repós projektnél, fork-fejlesztések szekció formátuma (csak
  NÉV + tömör leírás) -- lásd: `/home/neon/marveen/docs/rules/readme-karbantartas.md`.
- **Rendszerfrissítés update-biztonsága és recovery -- SZABÁLY (Peti 2026-07-05)** -- update.sh
  biztonsági elvei: tracked fájl soha nem marad uncommitolva update előtt, minden operatív script
  verziókövetett, kötelező checkpoint update előtt, éles rollback csak Peti jóváhagyásával --
  lásd: `/home/neon/marveen/docs/rules/rendszerfrissites.md`.
