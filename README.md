# Marveen — MikroB fork

![Marveen Banner](banner.png)

[![Node.js](https://img.shields.io/badge/Node.js-20+-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite](https://img.shields.io/badge/SQLite-FTS5+Vector-003B57?logo=sqlite&logoColor=white)](https://www.sqlite.org/)
[![Claude Code](https://img.shields.io/badge/Claude_Code-Anthropic-D97757?logo=anthropic&logoColor=white)](https://claude.ai/code)
[![Ollama](https://img.shields.io/badge/Ollama-nomic--embed-000000?logo=ollama&logoColor=white)](https://ollama.com/)
[![Telegram](https://img.shields.io/badge/Telegram-Bot_API-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots)
[![Slack](https://img.shields.io/badge/Slack-Socket_Mode-4A154B?logo=slack&logoColor=white)](https://api.slack.com/)
[![Discord](https://img.shields.io/badge/Discord-Bot-5865F2?logo=discord&logoColor=white)](https://discord.com/developers/docs/intro)

> Önállóan dolgozó AI-ügynökflotta, Claude Code-ra építve.

Ez a [Marveen](https://github.com/Szotasz/marveen) (Szota Szabolcs) saját fork-ja: **MikroB**, egy CEO/CTO alkatú fő-ügynök és egy szerep-alapú ügynökcsapat, amely Telegramon kommunikál, önállóan dolgozik, és a munkát kockázat-alapú review-gate-eken vezeti át. A fork a bázishoz képest főleg **üzemeltetési robusztusságban, biztonságban és flotta-workflow-ban** tér el (lásd [Jelenlegi fejlesztések](#jelenlegi-fejlesztések)).

Ez a repo a **háttérszolgáltatásokat** adja; a Telegram-kommunikációt a Claude Code Channels kezeli.

Marveen is a self-hostable **agent harness** for Claude Code: it runs a team of AI agents, each with its own chat channel (Telegram, Slack or Discord), persistent memory, scheduled tasks, and MCP tools, lets them delegate work to one another, and gives you a web dashboard to watch and steer them.

## Funkciók

- **AI ügynökcsapat**: több szerep-ügynök (backend, frontend, QA, biztonság, üzleti), külön memóriával és személyiséggel; MikroB koordinál
- **Kockázat-alapú review-gate-ek**: minden kész kártyát min. 2 független ügynök ellenőriz (QA mindig + biztonsági gate a kockázat szerint); a készítő sosem sajátot
- **Mission Control dashboard**: http://localhost:3420 — memória, kanban, ügynökök, ütemezés, Vault, terminál
- **Inter-agent kommunikáció**: az ügynökök közös SQLite üzenetsoron delegálnak egymásnak
- **Kanban**: AI auto-bontás, swimlane, WIP-limit, card-aging, Gantt-nézet, kártya-esemény audit
- **Memória**: hot/warm/cold/shared tier, hibrid keresés (FTS5 + `nomic-embed` vektor, RRF), napi napló, salience decay
- **Heartbeat + fokozatos autonómia**: csendes háttér-monitorozás, csak fontosnál szól
- **Ütemezett feladatok**: cron-alapú task/heartbeat futtatás
- **Vault**: MCP-titkok + SSH-kulcsok/szerverek titkosított kezelése (AES-256-GCM)
- **Öntanulás**: az ügynökök skilleket írnak/patch-elnek a munkájukból (progressive disclosure)

## Egyedi fork-fejlesztések (amiért külön fork)

A MikroB-fork saját fejlesztései a Marveen-bázison felül, főleg a **flotta-workflow, a review-gate-ek és a platform-robusztusság** rétegében. A lista a **jelenlegi állapotot** írja le; a történeti részletek a git-logban és a `DECISIONS.md`-ben élnek.

A lista **kategóriákba** van rendezve (11, alább), hogy egy új olvasó ne egy 95+ elemű lapos listában keressen. **Új fork-fejlesztés mindig egy meglévő kategóriába kerül** (vagy -- ha tényleg egyik sem illik -- egy új, 12. kategóriát nyit), sose a lista végére fűzve kategória nélkül.

### Flotta-orchesztráció (kanban, dispatch, gate-ek)

- **Kártya-függőségek (predecessor/successor)**: irányított sorrend-él két kanban-kártya között, a `parent_id` tartalmazás-hierarchiától függetlenül. Egy nem teljesült előfeltétel visszatartja a kártyát az előrelépéstől; a bypass jogosultsághoz kötött és auditált.
- **Kártya-blokkolók tényleges érvényesítése**: a dashboard kártya-részletező moduljának "blokkoló" linkje (egy másik, a predecessor/successor éltől független jelölés) most ugyanazt a státusz-kapu ellenőrzést kapja, mint egy formális függőség -- az egyik fajta él nem fogadott el hallgatva egy olyan jelölést, amit a felhasználó az előbbinek hitt.
- **Kártyahivatkozás mindkét olvasónak**: egy üzenetbe vagy kommentbe írt kártya-azonosító a mentés előtt a `#sorszám (azonosító)` alakra normalizálódik. A sorszám a dashboardnak szól, a zárójeles azonosító pedig annak az ügynöknek, aki a kártyát meg is akarja nyitni: az API kizárólag azt fogadja el. Az átalakítás önmagára is alkalmazható, tehát egy idézett szöveg nem torzul tovább.
- **Helyi-LLM draft elbírálás kikényszerítése**: egy kártya, amire a helyi modell draftot posztolt, nem adható át a gate-nek, amíg valaki kimondottan el nem bírálta (elfogadva / részben / elutasítva / felesleges). Mind a négy kimenet elfogadható; a draft nem magát bírálja el, és a jelzésnek a legfrissebb draftnál újabbnak kell lennie. A „felesleges” arra való, amikor a draft jó volt, de nem vettek át belőle semmit -- elutasításként könyvelve ez a helyi modell minőségi hibájának látszana, pedig időzítés kérdése. A négy érték egyszerre mozog a guardban, a hibaüzenetben, a skillben és a dispatcher szövegében: ezt teszt tartja együtt, nem figyelem.
- **Helyi-LLM-draft egységes belépési pont önjáró kártyafelvételnél**: amikor egy szerep-ügynök a saját soros dispatchjében veszi fel a következő kártyát (nem a központi orchesztrátortól kapja), ugyanaz az egyetlen script fut le, ami a másik dispatch-útvonalon is: modell-egészség-ellenőrzés, majd a kártya tartalma alapján helyi/online döntés, LOCAL esetén helyi draft-kísérlet és a felvétel mindkét úton egységes attribúcióval naplózva. A draft-kísérlet sosem gátolja magát a kártyafelvételt, és egyetlen kapcsolóval teljesen kikapcsolható.
- **Helyi-LLM telepítettség-kapu**: hálózat nélküli, olcsó előellenőrzés, ami a teljes helyi-először draft-ágat (önjáró kártyafelvétel, dispatch-időben futó klasszifikáció, offload) egyben kihagyja azon a gépen, ahol nincs telepítve helyi modell -- külön állapot attól, hogy a telepített modell épp fut-e.
- **Dispatch route-verdikt lefedettség**: egy soft, sosem blokkoló audit megmutatja, hány friss kártyafelvétel maradt route-döntés nélkül, külön a gate-FAIL utáni újranyitásoktól (azok nem új döntés), kizárva a Fázis/szülő-kártyákat (azokat nem építi senki közvetlenül), és jelölve, hány hiányzó dispatchnek nem volt actorja. A dashboard "Utolsó kártya-döntések" panelje felszínre hozza.
- **Helyi-LLM fő kikapcsoló gomb**: egyetlen, dashboardon kapcsolható be/ki állapot, amit minden helyi-először belépési pont (kártya-draft, routing, offload, i18n-draft) elsőként olvas. Kikapcsolva minden ilyen pont online-ra esik, a helyi modellt semmi nem hívja meg; a kapcsoló maga sosem indít el semmit.
- **Átfedés-jelzés REVIEW előtt**: egy ügynök a saját branch-ét összeveti minden más, még nem landolt `agent/*/work` és `card/*` branch-csel -- ha ugyanazt a függvényt módosították (git diff hunk-kontextus egyezés, nem puszta fájl-egyezés), jelzi a másik branch/kártya nevét. Csak jelez, sosem blokkol, kapcsolóval kikapcsolható.
- **Boot-reconcile tiszteli a manuális dispatch-pause-t**: aktív pause alatt a boot-indító csak naplózza, melyik ügynököt/kártyát indítaná el, de nem indít semmit; olvashatatlan vagy sérült pause-fájl ugyanúgy aktívnak számít (fail-closed).
- **Self-pace governance hard-gate**: hook, ami megakadályozza, hogy egy ügynök beütemezze a saját jövőbeli körét (cron, `tmux send-keys`, ütemezés-API, `/loop`). Az ügynök bemenet-vezérelt marad.
- **Skill-map provisioner**: minden ügynök `.claude/skills/` halmaza egy központi térképből (fleet-core + szerepenkénti lista) áll össze induláskor, szimlinkkel -- egy javított globális skill mindenkihez azonnal eljut, és egy meglévő, kézzel patchelt skill-másolat sosem íródik felül.
- **Kockázat-alapú review-gate rendszer**: minden kész kártyát legalább két független ügynök ellenőriz, QA mindig, plusz kockázat szerint Cybersec és/vagy Cybered. A készítő sosem ellenőrzi a sajátját, és csak PASS/GO után zárul a kártya.
- **Teljes értékű audit protokoll**: kötelező, sorrendezett audit-lefedettség (leltár, RBAC pozitív/negatív, superadmin-folyamatok, API + DB, teljesítmény, STRIDE/OWASP, WCAG, i18n, reziliencia). Ami nincs tesztelve, az töröttnek számít.
- **Fleet-workflow**: 4+ szintű Fázis/Feladat/alfeladat bontás parent-child kártyákkal, felelős + `[NN%]` haladásjelző + színes ügynök-label, beragadás-detektálás, dinamikus park-ellenőrzés, frontend-pairing és flow-connectivity kényszerítés.
- **Hatókör-állítás ellenőrző a teszteken**: megnézi, hogy egy teszt-fájl fejléce állít-e olyan API-útvonalat, amit a fájl valójában soha nem ér el. A csendes üres lefedettséget célozza: a zöld futás és a fájl neve önmagában nem bizonyíték. Jelentő eszköz, nem kapu -- a forrás-kontraktus-őrök jogosan nem hívják a kiszolgálót.
- **Lint-racsni a landolási kapuban**: a lint-hibák száma szabályonként nem nőhet egy landolással; a meglévő hátralék megmarad, de minden új hiba blokkol. Ha maga a MÉRÉS romlik el -- a fa nem elemezhető, több korlátozott szabály egyszerre pontosan nullára esik, vagy a futás fájlokat néz végig és nulla leletet ad --, a racsni ezt külön mondja ki, megnevezi melyik jel szólalt meg, és nem hasonlít; ilyen állapotban a baseline frissítését is megtagadja. Korlátot létrehozni külön parancs (`--bootstrap`), hogy a baseline törlése ne kapcsolhassa ki csendben az egészet.
- **Dedikált e2e-tesztelő ügynök (T Eszter)**: külön flotta-ügynök élő, böngészős e2e tesztelésre valós Chromiumon, RBAC-hierarchikus user-story módszertannal, funkciónként pozitív és negatív bizonyítékkal. Nem gate-tag, a bizonyítékait a QA gate használja.
- **Projekt-prioritás a kiosztásnál**: a dashboard kanban-szűrősorában egy vagy több projekt kijelölhető; a kijelölt projektek kártyái mennek elöl minden kiosztásnál, a felsorolás sorrendjében. Üres lista esetén a sima kártya-prioritás dönt.
- **Elavult dispatch eldobása kézbesítéskor**: egy kártya-dispatch, ami sorban állt, amíg a címzett dolgozott, kézbesítés előtt újra megnézi a táblát -- ha a kártya azóta elkészült vagy gate-re került, a router eldobja a sor lezárásával (időbélyeggel és indokkal, a tartalom megmarad) ahelyett, hogy elvinne egy kört. Mérve: egy ügynök tíz sorban álló dispatchjéből hét már elavult volt, mert a munkát a tábláról vette fel. Fail-open: ha a kártya nem olvasható ki, kézbesít.
- **Üzenet-szintű ébresztési osztály (`wake`)**: egy inter-agent üzenet kimondhatja, hogy a címzett következő természetes ellenőrzésére szól, nem azonnali megszakításra. Az ilyen üzenet ugyanúgy bekerül a postafiókba és ugyanúgy kézbesül, csak nem indít miatta senki külön kört. Alapértelmezés az ébresztés, és csak a fő-ügynöknél lehet lekapcsolni, mert egyedül neki van saját, magától futó postafiók-ellenőrzése. A csendet nem szabad szöveggel kérni: a küldő egy nevesített üzenetosztályt ad meg, és csak a kódban rögzített, zárt listán szereplő osztály kap csendet -- minden más, ismeretlen vagy elgépelt osztály ébreszt.
- **Token-égés elleni re-dispatch guard**: minden automata meglökés és újra-dispatch egy közös guardon megy át (liveness- és haladás-ellenőrzés, kártyánkénti exponenciális backoff, kemény felső korlát), utána egyszer eszkalál emberhez.
- **Gate-ébresztés csak valódi munkára**: a nudger csak azt a gate-ügynököt ébreszti, akinek ténylegesen van megválaszolandó kártyája, nem minden gate-et minden `waiting` kártyára.
- **Gate pre-triage**: a QA/Cybersec gate előtt lefutó, ingyenes, determinisztikus első kör, ami a visszatérő mechanikus hiba-osztályokat listázza (hiányzó teszt, vacuous assertion, parancssorba került titok, tsc-állapot). Sosem ad verdiktet, a gate bemenete.
- **Gate-round-boundary anchoring**: a rendszer a Gate-SHA-hoz köti, mely kommentek tartoznak az aktuális gate-körhöz, tehát egy régi verdikt nem számít friss jóváhagyásnak a legutóbbi commitra.
- **Kártyazárás-ellenőrző**: megmondja egy kártya kommentjeiből, hogy a kijelölt gate-ek verdiktjei ugyanarra a szállítmányra szólnak-e, és hogy az a szállítmány az, amit a kártya most ad. Az összevetés tartalom-alapú, nem sha-egyenlőség: egy munka-commit és az őt landoló merge különböző shák ugyanarról a kódról. Ha egyik commit sem oldható fel, azt külön állapotként mondja ki, nem jóváhagyásként. A verdikt SZERZŐJÉT is nézi: egy olyan PASS, amit nem az a gate írt és amitől a gate maga sosem adott verdiktet, külön válasszal áll meg a csendes rendben helyett. A gate saját korábbi verdiktje veszi át a helyét, ha van; egy elutasítás viszont attól függetlenül érvényes, ki írta le. Végül megkérdezi azt is, hogy a jóváhagyott commit egyáltalán rajta van-e a fő ágon: egy tökéletesen egyetértő verdikt-sor szólhat olyan munkára, ami sosem landolt, és csak egy ágon létezik. A vizsgálat leszármazás-alapú, nem sha-egyenlőség, mert a landolás merge-dzsel történik; ha a kérdés nem megválaszolható, azt is kimondja jóváhagyás helyett.
- **Landolási gate-verdikt kapu**: a push előtt megkérdezi a táblát, hogy a landolni készült shára tényleg van-e áteresztő gate-verdikt, ahelyett hogy a landoló saját "gate-teljes" állítását elhinné. Egy áteresztő verdikt csak attól számít, aki azt a gate-szerepet viseli; egy elutasítás attól számít, aki leírta, és semmilyen kapcsoló nem írja felül.
- **Landolás-előkészítő + teljes-suite bizonyíték**: egy külön, kártyánként hívható lépés megépíti a merge-commitot, lefuttatja rá a teljes suite-ot a szemafor-szkripten át, és a végeredményt (sha, a merge FA-hash-e, teszt-számok, log-útvonal, futtató) GÉPILEG rögzíti -- nem szabad szöveges kommentből olvasva. A tényleges landolás a push előtt ezt a rekordot nézi meg a saját merge-eredménye fa-hash-éhez: egyezés esetén mehet, eltérés vagy hiány esetén off/warn/enforce kapcsoló szerint viselkedik. A teljes suite-ot maga a landoló sosem futtatja újra.
- **Gate-verdikt szkenner közös szótára**: a verdikt-felismerő minták egyetlen közös könyvtárban élnek, a gate-enkénti privát másolatok helyett, és felismerik a ténylegesen használt verdikt-alakokat is.
- **Tömeges státuszírás attribúció-kényszere**: a kanban státusz-eseményei mostantól indokot is hordoznak, és amint egy rövid időablakon belül sok kártya státusza változik, a további státuszírás csak felelőssel (`actor`) és indokkal (`reason`) megy át. Egy-egy kártya mozgatását nem érinti; a `force` nem kerüli meg, mert az más állítás. A visszautasítás nem ír eseményt, tehát az ablak magától kiürül.
- **Kanban-reláció-gráf**: polimorf él-tábla arról, melyik kártya melyik fájlt érintette, melyik döntéshez tartozik és melyik shán volt gate-elve. A táblát a flotta MÁR használt jelöléseiből (`Gate-SHA:`, `Pair-FE:`/`Pair-BE:`, `parent_id`) tölti fel egy kinyerő és egy git-sweep lépés, tehát nulla új tagging-teher; egy olvasó API (`GET /api/kanban/relations` + két kétugrásos végpont) szolgálja ki, a memória-oldal gráfja pedig bekapcsolható második rétegként rajzolja.
- **Figyelt közösségi skillek ügynökhöz rendelve**: a vendorolt, de ügynök-prompt által meg nem nevezett skillek (intent-layer, unlazy, doubt-driven-development, context-engineering, idea-refine, documentation-and-adrs, anti-slop frontend design-taste) explicit hivatkozást kaptak a megfelelő szerep-ügynökök prompt-jaiban, hogy ne csak elérhetők, de ténylegesen használtak is legyenek.
- **DECISIONS.md-hiány strukturális őre**: egy `waiting`-be lépéskor megnézi, hogy a kártya legfrissebb Gate-SHA-jának diffje tartalmaz-e a kártya ID-jére hivatkozó DECISIONS.md sort; ha nem, figyelmeztet (nem blokkol), kivéve egy "nem triviális" (FÁZIS/FELADAT/HIGH/URGENT/[SEC]) kártyánál, ahol blokkol. A cél a prózaként dokumentált Döntésnapló-szabály strukturális kikényszerítése, mert öt kártya bukott QA-n egyetlen nap alatt kizárólag ezen a hiányon.
- **Kötelező spec-sablon nem triviális kártyához**: a kockázatos/magasabb-prioritású kártyák leírásának kötelező öt szakasza (kontextus, követelmények, ellenőrizhető elfogadási kritériumok, nincs benne, feltételezések -- utóbbiban explicit termékdöntés-jelzéssel), jelenleg figyelmeztető (nem blokkoló) kapuval, és automatikus jóváhagyás-kéréssel, ha egy feltételezés termékdöntést jelöl.
- **Hitelesített urgens/STOP kézbesítés a fair-batch sorban**: egy inter-agent üzenet csak akkor élvez elsőbbséget a kiosztásnál, ha a hitelesített jelző (in-process írás vagy jóváhagyott eszközkulcs) áll rajta, nem a sima szöveges tartalma vagy a bejelentett feladó -- a megosztott dashboard-tokennel bárki küldhető tartalom ezt nem tudja hamisítani. A fair, kör-körös elosztó ezeket a sorokat a saját recipiens-sorukon belül előresorolja, így egy elakadt címzett STOP-ja/urgens sora nem várja ki a többiek hátralékát.
- **CLAUDE.md index-struktúra önálló kapu**: a `scripts/claude-md-split-reachability-check.py` a korábbi egyirányú "semmi nem veszett el" ellenőrzésen felül azt is méri, hogy egyetlen szabály-index bullet se LEGYEN kikommentelve/kódblokkba csomagolva, rejtett (<64 helyett >=71 látható bullet), ne mutasson nem létező vagy relatív linkre, és a bullet szövege szó szerint megtalálható legyen a saját linkelt docs/rules fájljában -- RedHat 10 mutánsa mind elpirosítja (`scripts/claude-md-split-reachability-check.selftest.py`), és ez a kapu most a vitest suite-ban is fut (`src/__tests__/claude-md-split-reachability.test.ts`), tehát egy jövőbeli gyengítés landolás előtt pirosat ad, nem csak kézi futásra. A kapu szabály-SZÁMOT is követ szekciónként (duplikátum/átszámozás ÉS hiányzó index-sor, nem csak egy darabszám-küszöb), a kettőzött szekció-fejlécet is kizárja, és a 19./8a. (kézzel parafrazeált) bullet pontos szövegét külön pin-eli. Szándékos szabály-szövegváltozásnál a `--update-baseline <old-ref> CLAUDE.md docs/rules --yes` egyetlen parancs frissíti a `docs/rules/.reachability-baseline.json` alapvonalat (ugyanazon commitban, mint a szabály-módosítás) -- nélküle egy legitim átfogalmazás örökre pirosra vinné a suite-ot. Az `--update-baseline` minden hiányzó sort REWORD/REMOVED-re osztályoz (`difflib` hasonlóság a jelenlegi korpuszhoz) és egy valódi törlést (nincs hasonló sor sehol) megtagad, amíg a kiírt rövid hash-t `--allow-removal <hash>` formában explicit meg nem nevezed; a 19./8a. pin-elt bullet bármilyen szövegváltozását ugyanígy megtagadja, a RÉGI és ÚJ szöveget egymás mellett kiírva, amíg `--allow-pin-change <szabály-id>` nem nevezi meg -- a `--yes` önmagában sem egy kiesett szabályt, sem egy megfordított bullet-et nem fogad el csendben.

### Git/worktree/landolási infrastruktúra

- **Ügynökönkénti worktree + ellenőrzött landolás**: minden ügynök a saját git-worktree-jében dolgozik saját indexszel, a landolás pedig egy eldobható worktree-ben mergel `develop`-ba, teljes teszt után pushol.
- **Kártyánkénti ág + gate-kötött landolás (`--card`)**: egy kártya saját `card/<id>` ágon és worktree-ben épül az ügynökönkénti közös ág helyett, és a landolása a kártya saját, a leírásában kijelölt gate-jeinek EGYÜTTES jóváhagyásához van kötve (nem csak QA-hoz) -- egy kijelölt gate hiánya vagy elutasítása megtagadja a landolást, kivéve ha `--allow-ungated`, amit a kártyán is rögzít. A tömeges `--all` söprés soha nem landol, csak listáz. A dispatch/self-advance út `MARVEEN_CARD_WORKTREE=1` mellett szintén ezt a módot veszi fel (opt-in, alapértelmezés OFF); a card/<id> worktree-ket a `store/marveen-card-worktree-cleanup.sh` söpri, csak landolt + idle + tiszta fát távolítva, dry-run alapértelmezéssel.
- **Worktree-izoláció a függőség-könyvtárban is**: az ügynök-worktree-k függőség-könyvtára eddig könyvtár-szimlink volt a megosztott klónba, ami egyetlen kontrollra (egy guard-hookra) bízta a védelmet -- egy `cd <worktree>/<dep-dir> && rm -rf ../src` a MEGOSZTOTT klón forrását törölte, mert a `cd` a feloldott könyvtárba visz. A `store/agent-worktree-deps.sh` valódi könyvtárrá alakítja; a bejegyzésenkénti szimlink NEM megoldás, csak eggyel mélyebbre tolja a kijáratot. Opt-in, worktree-nkénti rollouttal, és a lassú másolás külön szkriptben van, hogy a dispatch-utak gyors "biztosítsd hogy megvan" hívása másodperces maradjon.
- **Fork-oldali horgony az ütközés-mentesítéseken**: a fork/upstream ütközés-guard mentesítései eddig csak az upstream mozgására avultak el. Egy mentesítés mostantól megnevezhet egy tényt a SAJÁT fánkról is (van-e ott egy adott szimbólum), és ha az a tény megváltozik, a mentesítés újradöntést kér. Opcionális: csak a ténylegesen megadott horgony kényszerül ki.
- **Landolás utáni automatikus újraépítés**: ha egy landolás forrást érint, a landoló a sikeres push után újraépíti az élő telepítés build-könyvtárát, sorosítva és a landolást soha meg nem buktatva. Szolgáltatást nem indít újra -- az külön, megerősített lépés marad.
- **Landed-check**: read-only eszköz, ami megmondja egy commitról, hogy tényleg élesben van-e (merge-elve, a HEAD-fában, a lemezen, és a `dist` ebből épült-e). Sweep módban a kanban gate-elt kártyáit méri végig.
- **Verziókövetett operatív scriptek + tracked CLAUDE.md**: minden monitor- és operatív script, valamint a `CLAUDE.md` verziókövetett; csak a runtime-adat (DB, token, state) marad ignorált.
- **Symlinken átíró node_modules-írás strukturális blokkja**: hook + gate-worktree recept, ami megakadályozza, hogy egy worktree-ből indított fájlművelet a symlinken keresztül a MEGOSZTOTT klón közös függőségi fáját írja át.
- **A dashboard frontend folyamatos szeletelése**: a monolit `web/app.js` külön betöltött szeletekre bomlik, ugyanazzal az overlay-mintával, mint a fork-fájlok, így egy jövőbeli upstream módosítás konfliktus-felülete arányosan csökken.
- **Batch-landolás (merge queue)**: `marveen-land.sh --batch <id>:<agent>,...` több gate-zöld kártyát egyetlen worktree-ben mergel, egy teljes suite-futással és egy push-sal landolja -- a kapcsoló hiánya byte-azonos a sima, egykártyás landolással. Egy kártya, amit az egykártyás út elutasítana, a batch-ből is kiesik név szerint; a többi folytatódik. Piros kombinált futásnál nincs bisect-trükk: a batch eldobásával a túlélő kártyák a bevált, egykártyás úton landolnak egyenként.
- **Build-freshness őr**: látható figyelmeztetés landoláskor és egy riasztó timer, ha a lefordított `dist` elmarad a landolt forrástól, mert a landolás szándékosan nem épít és nem indít újra semmit.
- **Döntésnapló-unió szinkron irányban is**: ha egy ügynök a saját ágába mergeli be az integrációs ágat és a `DECISIONS.md` ütközik, egy szkript ugyanazzal a szerkezeti ellenőrzéssel oldja fel, mint a landolás -- de az integrációs ág tartalmát teszi előre, az ügynök saját bejegyzését a fájl végére. Így a napló minden landolás után hozzáfűzés-alakú marad, és nem blokkolja a többi párhuzamos ágat. A merge irányát ellenőrzi, nem feltételezi, és a merge-öt nyitva hagyja: a commit a hívó lépése.
- **README bullet auto-unió a landolásban**: ha két ág egyszerre vesz fel új fork-fejlesztés bulletet ugyanoda, a landoló összefésüli őket kézi feloldás nélkül; minden más README-ütközésnél megáll.
- **Élő telepítés függőség-frissesség ellenőrzés a teszt-fa symlinkelés előtt**: a tesztfa a live telepítés node_modules-át csak akkor linkeli be változatlanul, ha az tényleg a saját lockfile-jának felel meg, nem csak akkor, ha a két lockfile szövege egyezik -- így egy el nem indított `npm ci` utáni élő telepítés nem adja tovább csendben a régi függőségeket.
- **WSL megosztott home-könyvtár takarítás-osztályozó**: a `/home/neon` alatt felgyűlő egyszer-használatos gate/land/test worktree-ket és probe-dirkeket KEEP/ACTIVE/DISPOSABLE/UNKNOWN-ra osztályozza (dry-run alapértelmezés), és csak a ténylegesen inaktív DISPOSABLE bejegyzéseket törli `--apply --yes`-re -- regisztrált worktree-nél `git worktree remove`-dal, soha ha commitolatlan munka van rajta.
- **Globális hook-másolat ellenőrzés csak az élő telepítésen**: egy teszt, ami a projekt-másolatot a globálisan regisztrált `~/.claude/hooks` másolattal veti össze, csak akkor fut, ha a vizsgált fa tényleg az élő telepítés -- a globális másolat landoláskor nem frissül automatikusan (külön lépés), így egy eldobható landolás-előtti worktree-ben ez mindig deterministán eltérne, nem mond semmit a vizsgált változásról.

### Biztonsági guard-hookok

- **npm-only csomagkezelő-őr**: `preinstall`-ban futó guard, ami megtagadja az idegen csomagkezelőt (pnpm/yarn), mert az csendben lecserélheti egy élő szolgáltatás függőségi fáját és eltörheti a natív SQLite-bindinget.
- **Stray-pnpm riasztás a szolgáltatás-indulásban**: a szolgáltatások indulás előtti ellenőrzése észreveszi egy MÁR megtörtént pnpm-install nyomait, újraépíti a natív bindinget, és riaszt, nem csendben javít.
- **Blast-radius kapu**: sok modul által importált hub-fájl első szerkesztését blokkolja munkamenetenként egyszer, és kiírja a mért hívói kört, hogy a hatás a szerkesztés ELŐTT látszódjon.
- **Bash egress-kapu**: PreToolUse hook, ami a Bash-parancs tényleges hálózati CÉLJÁT nézi, nem a parancs szövegét és nem csak a curl alakját: curl/wget/nc/telnet/socat, hálózati API-t megnevező interpreter-egysorosok és `/dev/tcp` egyaránt. A localhost engedett, a külső cél verziókövetett allowlist-fájlból, a feloldhatatlan cél tiltott. Log-only vagy ténylegesen blokkoló módban is futhat (flottaszintű, visszakapcsolható kapcsolóval), kill-switchcsel és parancsonkénti kivétellel; a naplóban a hívó ügynök neve is rögzül.
- **Egress-allowlist OS-szintű zárolás** (kártya 4d923262): a szöveges software-gate (fent) mellett root-tulajdon + immutable flag védi `store/egress-allowlist.json`-t és a `store/egress-allowlist.history/` könyvtárat az ügynök-oldali fájlrendszer-írástól -- a `store/bash-egress-allowlist.json` (git-követett, kimaradt a zárolásból, mert az `update.sh` git-pull-ja elakadna rajta) marad a software-gate alatt. A zárolást és visszavonását a `store/egress-allowlist-os-lock.sh` (symlink-biztos, fd-alapú `store/egress-allowlist-os-lock-fd.py` segédprogrammal, idempotens, `--dry-run`) végzi; Peti futtatja egyszer, root-tulajdonú, ügynök által nem írható útvonalról telepítve (lásd a szkript saját fejlécét). Egy root-tulajdonú kapcsoló-fájl (`/etc/marveen/egress-lock-enabled`) jelzi minden olvasónak (egress-gate hook, dashboard-baseline, agent-scaffold, yt-ingest), hogy a `store/` könyvtár esetleges átnevezését/újra-létrehozását is bizalmatlannak kezelje -- a két zárolt inode önmagában nem védi az ÚTVONALAT. Maradék, dokumentált kockázat: a dashboard baseline-watcherének history-írása zárolt állapotban csendben elmarad (meglévő best-effort try/catch), ezért a szerkesztés menete zárolás-feloldás -> szerkesztés -> várakozás -> újra-zárolás.
- **Gemini-hívás agy-útvonalon**: az orchesztrátor és az offload-dispatch alapértelmezés szerint az Antigravity CLI (`agy`) wrappert hívja a Gemini-hívásokhoz a közvetlen REST API helyett; a `store/gemini-rest-fallback-enabled` fájl jelenlétével a REST-útvonal visszaállítható.
- **Gemini agy hálózati jail**: a külső AI-modell binárisát (`agy`) bwrap sandbox, `--unshare-net` hálózati izoláció és UNIX socket-alapú átmenő proxy kombinálja izolálttá; a proxy explicit allowliston kívüli minden kérést blokkolja (CONNECT tunnel és absolute-form HTTP egyaránt). Maradék kockázat: a proxy a CONNECT célnevet validálja, nem a TLS-alagúton belül utazó HTTP Host fejlécet (domain-fronting), amelyet RedHat elfogadható, dokumentált maradéknak minősített.
- **Gemini-útvonal pozitív jelölő ("gemini-ok")**: egy kártya csak akkor mehet a külső Gemini API-ra, ha a meglévő denylist (projekt-allowlist, tiltott tag-ek, érzékeny-szó tartalomszűrés) MELLETT egy explicit `gemini-ok` label-t vagy `[GEMINI-OK]` cím-előtagot is visel -- hiányzó jelölő = BLOKKOLT, függetlenül a többi szűrőtől. Az illesztés normalizáló, nem karakterre pontos egyezés (kis/nagybetű, ékezet, teljes szélességű és egyes cirill hasonmás betű is elfogadott), de a szó egészét kéri, egy "gemini-okay" vagy csupasz "ok" nem elég. A jelölő felrakása (label létrehozása/átnevezése `gemini-ok`-ra, vagy meglévő ilyen label kártyára tétele, vagy a cím-előtag beírása) fenntartott szereplőhöz kötött.
- **`cd <könyvtár> && grep|sed|cat ...` permission-wedge kapu**: blokkolja azt a parancsalakot, aminél a permission-engine nem tudja feloldani a könyvtárat és jóváhagyást kér, mert egy flotta-ügynök paneljében nincs, aki válaszoljon, és a panel órákra beragad.
- **Rate-limit kulcs-normalizálás**: az IP-alapú rate-limit kulcs a parse-olt IPv6-csoportokból bontja ki az IPv4-mapped címeket, szigorú range-check-kel, így az IPv6-reprezentáció váltogatásával nem lehet megkerülni a limitet.
- **Shebang-futtathatóság guard**: repo-szintű teszt, ami elbukik, ha egy shebanggel kezdődő követett fájl nem futtatható index-móddal van commitolva. Egy nem futtatható operatív script némán bukik (a hívó `|| true`-ja elnyeli az exit 126-ot), és a WSL-es fájlrendszer helyben eltakarja a hibát.
- **Fenntartott, folyamaton belüli küldő-azonosítók**: az üzenet-API megtagadja a fenntartott rendszer-küldőneveket a HTTP-felületen, tehát egy hitelesített rendszer-direktívát csak folyamaton belüli író tud létrehozni, és a címzett ezt ellenőrizni tudja. Upstream nem ismeri.
- **Fenntartott nevű ügynök-könyvtár ejtése és tripwire**: az `agents/` alá kézzel létrehozott, fenntartott nevű könyvtár nem kerül be az ügynök-listába, tehát semmi nem küld a nevében; a fenntartott vagy rosszul formált nevű könyvtárról egyszeri riasztás megy a fő ügynöknek, a tartalmáról karantén-másolattal.
- **Email-küldő MCP-szerverek deny-by-default kapuja**: a Gmail-connector és a Resend MCP szerver TELJES tool-készlete tiltott alapból, kivéve egy szűk, explicit olvasás/draft-allowlistet; egy tool-név lista helyett a szerver egésze van gate-elve, hogy egy új vagy máshogy elnevezett küldő-tool ne csúszhasson át néven.
- **Email-approval-gate + outgoing-copy-gate család**: a fő ügynöknél szint-tudatos email-jóváhagyási kapu (hard-deny / jóváhagyás-ellenőrzés tartalom-hash alapján / autonóm), a sub-agenteknél feltétlen hard-deny; mindkettő mellett egy kimenő-szöveg auditor minden csatornára (email, Telegram/Discord-válasz, bash-ből hívott küldés), amely magyar helyesírást, tiltott névmintát és heredoc/subshell-be rejtett küldést is észrevesz, beleértve azt, amikor egy jelentés-szöveg csupán EMLÍTI a küldés-mintát (ez nem számít küldésnek).
- **Zajos parancsok transzparens átírása**: egy install/build/teszt-futtatás alakú parancsot a hook opt-in módban nem blokkol, hanem csendben egy szűrt kimenetű wrapperen keresztül futtat, extra kör-utazás nélkül; alapértelmezésben a korábbi blokkoló javaslat marad. A wrapper maga kis kimenetnél érintetlenül továbbadja az eredményt, és a `git log`/`git diff --stat` kimenetét a legújabb bejegyzésektől tartja meg, nem az utolsó pár sort.
- **Memória-API tartalom-szűrő parancsszintaxis-mintákkal**: a mentett memória-tartalom egy gyanús-minta szűrőn megy át, ami a prompt-injection idiómák mellett parancs-szintaxist (curl-hívás, `bash -c`, `eval(`, `exec(`, `import subprocess`, `rm -rf`) is elutasít -- szándékosan szigorúbb, mint az upstream saját változata, ami ezeket a mintákat gyenge precizitás miatt törölte.
- **Gate-ügynök explicit azonosság a megosztott-memória injekciónál**: minden gate-ügynök (QA, QA2, WhiteHat, WhiteHat2, RedHat) saját SessionStart hook-parancsa a saját nevét is átadja, nem a munkamenet könyvtárából kitalált azonosságra hagyatkozik -- így egy nem-kanonikus futási könyvtár (gate-worktree, élő klón gyökere) nem tudja megkerülni a gate-ügynökökre vonatkozó kizárást.
- **Execution-surface tripwire off-box horgonnyal** (kártya 08f024cd, RedHat 8eca67f0 mitigáció #3, 2. kör a CYBERSEC NO-GO 43516 javításaival): sha256-manifest a hook-okról, a `.claude` settingsekről (a sajátján kívül MINDEN agent settingse és a home-é is), a tool SAJÁT fájljáról, MINDEN skillről (nem csak a vendoroltakról, a symlinkelt skill-root KÖNYVTÁRAKAT is a célpontjukkal rögzítve), a `dist/`-ről, a `store/*.sh`-ról és a `.git/hooks/`-ról, WORM-lánccal (manifest-hash + prevHash + trigger + HEAD + drift, mind a lánc-elem hash részeként) a megosztott UID miatti közvetlen fájlírásos tamperelés ellen. A `--check` SOHA nem lépteti előre a bázisvonalat, csak összehasonlít -- egyetlen bájt eltérés is ALERT; MINDKÉT parancs (`--check` és `--digest`) a TELJES láncot is visszafejti és leellenőrzi (nem csak az utolsó elem manifest-hash-ét), fail-closed: egy visszamenőlegesen szerkesztett régi lánc-elem bármelyik hívást "CHAIN INTEGRITY FAILURE"-re futtatja. Kizárólag két megbízott útvonal léptetheti előre (`--rebaseline`): a `marveen-land.sh` `sync_live_install()`-ja, de KIZÁRÓLAG ha az ÉLŐ install git fáját tényleg sikerült ff-forward-olnia, és a sikeres `update.sh` (health-check utáni, valódi siker). Egy megbízott rebaseline MÁR NEM nyeli el nyomtalanul egy korábbi tamperelést: ami előtte változott, a `drift` mezőben rögzül (git-tracked felületen -- `scripts/hooks/`, `store/*.sh` -- "unexplained", ha a git diff nem magyarázza; minden más, nem git-követett felületen -- `dist/`, `.git/hooks`, settings, skillek -- "unverified", hogy ne fulladjon zajba a valódi jelzés). A `HEAD-MISMATCH` jelzést a 2. kör KIVETTE (nem újradefiniálta): a napi ~18 landolás mellett majdnem minden régi lánc-elemen téves riasztást adott volna, ami hozzászoktatná az olvasót, hogy ne nézze a FLAG oszlopot -- egy hamisított, de megbízható trigger-prefixű `--rebaseline` emiatt sem volt soha megbízhatóan megkülönböztethető, ezt a korlátot a tool saját docstringje most kimondja. Egy nem-reguláris figyelt bejegyzés (FIFO, socket) KIND szerint rögzül, soha nincs megnyitva -- egy FIFO megnyitása a hívó oldalon (land, update.sh) örökre lefagyna timeout nélkül, ezért mindkét hívási hely `timeout`-tal is védett. A napi digest (Telegram, a meglévő ütemezett-feladat útvonalon, nem a script küld közvetlenül) MINDEN nap elküldi a lánc fejét ÉS minden, az előző digest óta hozzáadott lánc-elemet trigger+HEAD+drift-tel, alert-állapottól függetlenül -- ez az off-box horgony: egy helyi, teljes átírás nem tudja visszamenőleg eltüntetni a már kiküldött napi digestet. Tudottan NEM figyelt felület (explicit döntés, nem hiányosság): `scripts/*.mjs` gate-szkriptek, `store/*.py` (a tool saját fájlján kívül), `store/*.json`. 3. kör (CYBERSEC GO conditional 43521, kártya cbfb7061): a `drift` alapjául szolgáló `store/.execution-surface-last-manifest.json` fájl MAGA is csak egy sima, ugyanazon UID által írható fájl volt -- egy hamisított, a már tamperelt élő állapottal megegyező másolat a drift-et üresen hagyta (`drift=none`), nyomtalanul; a `--rebaseline` MOST a fájlt csak akkor bízza meg, ha az SAJÁT hash-e egyezik a lánc fejének rögzített manifestHash-ével, különben minden git-követett-prefixű útvonal "unexplained"-nek számít a git diff eredményétől függetlenül, és a lánc-elem `baseline-untrusted=1`-et rögzít. A korábbi egységes `unverified=` mező is kettévált: `unverified-other=` (settings, skillek, `.git/hooks`) MINDIG a sapka elé kerül, hogy egy nagy `dist/`-újraépítés ne szorítsa ki a magasabb értékű útvonalakat; `unverified-dist=` külön. A `--digest` két új jelzést ad: `DRIFT-BASELINE-UNTRUSTED` és `DRIFT-UNVERIFIED-NONDIST`.
- **Per-ügynök MCP deny-lista, meglévő ügynökökre is**: az `AGENT_INHERITED_MCP_SERVERS` szűrő csak ÚJ ügynök létrehozásakor fut; a meglévő 17 ügynök mindegyike a közös `~/.claude.json` teljes MCP-készletét (filesystem, Stitch, hostinger, playwright) kapta, használattól függetlenül, mérten (`store/mcp-agent-usage-measure.py`). A gyökér-fix `agent-process.ts` `provisionIsolatedConfigDir`-jében van: MINDEN session-indításkor újra kiszámolja a `deniedMcpServers`-t a gyökér `.mcp.json` ÉS a közös `~/.claude.json` szervereiből, az `AGENT_INHERITED_MCP_SERVERS` lista és egy per-ügynök extra-keep adatfájl (`store/mcp-agent-allowlist.json`, mért valós szükséglet) együtt bővíti a megtartott kört; `code-review-graph`/`context7` és egy ügynök SAJÁT `.mcp.json`-ja sosincs letiltva. A `store/mcp-agent-denylist-apply.sh` ugyanezt a logikát futtatja le egyszer, azonnali hatással (dry-run alapértelmezett, `--apply`/`--rollback` EGYESÍT a meglévő tiltásokkal, nem felülír -- egy független, máshonnan odaírt tiltás megmarad).

### Helyi-LLM / offload rendszer

- **Kártya-építési útvonalválasztó**: dispatch-időben eldönti, hogy egy egyszerű, jól körülhatárolt kártya első teljes draftját a helyi modell írja-e meg. Minden kétséget ONLINE-ra old fel, és a kártya ugyanúgy végigmegy a szokásos gate-eken.
- **Útvonalválasztás-audit**: összeveti, hány kártya ment ténylegesen munkába azzal, hány útvonal-döntés készült rájuk, és jelenti, ha a döntési lépés kimaradt a dispatchből. Riport, nem kapu: nem blokkol dispatchet és nem mozgat kártyát. Csak a bekapcsolása utáni dispatcheket nézi, így a régi kártyák nem termelnek hamis leletet.
- **Kétrepós kártya-bizonyíték ellenőrzés**: megnézi, hogy egy kanban-kártyát megnevez-e commit BÁRMELYIK repóban, amiben a flotta dolgozik, és külön jelöli az explicit hivatkozást a puszta említéstől. A rövidített commit-azonosítót nem téveszti össze kártya-azonosítóval. Ha az egyik repó nem olvasható, megtagadja a választ ahelyett, hogy nullát jelentene.
- **Telepítés-hez kötött lokális-LLM állapot**: a `store/local-llm*.sh` verziókövetett, tehát futtatható másolatuk minden ügynök-worktree-ben ott van. A dashboard állapotát (modell kill-switch, kategória-kapcsolók, aktív modell, használati napló) ezért nem a szkript saját könyvtárából olvassák, hanem a FUTÓ TELEPÍTÉS store-jából, amit a checkout alakjából vezetnek le (`.git` fájl -> worktree -> fő klón). Enélkül egy worktree-ből indított hívás a dashboardon KIKAPCSOLT modellt is lefuttatta volna, mert a hiányzó állapotfájl helyesen azt jelenti, hogy nincs semmi letiltva. Ahol a levezetés nem sikerül, a szkript ezt kimondja stderr-en, nem hallgat.
- **Lokális-LLM offload rendszer (WSL GPU)**: a jól körülhatárolt, mechanikus kód- és szövegrészfeladatokat egy helyi Ollama-modell végzi Claude-token helyett, nyers kliens + memória-RAG wrapper formában, több tucat feladat-kategóriára.
- **Lokális-LLM auto-router policy-jel-család**: az offload-router a veszélyes authz/policy-megfogalmazásokat (access-default, tenant-scope, validáció-áthelyezés, jogosultság-emelés) online-ra kényszeríti, jel-családra általánosítva, nem szó szerinti mintára; a bizonytalan vagy üres input szintén online-ra esik.
- **Kétlépcsős offload-routing**: a determinisztikus blokklista `local` verdiktje után egy olcsó lokális hívás triage-osztályozóként még egyszer megkérdezi, biztonsági döntés-e a feladat, mert a szemantikus osztályt a szó-alapú szűrés nem zárja.
- **Internet nélküli first-run**: repóban szállított fallback modell-katalógus, amit a rendszer a tényleges hostra újraszámol, hogy az első futás cache és hálózat nélkül se adjon üres listát.
- **„Telepítve" és „bemérve" két külön állítás**: a modell-katalógus külön tartja nyilván, mikor lett egy modell letöltve és mikor lett ténylegesen bemérve, tehát egy frissen lehúzott súly nem tűnik bemértnek.
- **Kiadó-bizalmi kapu a modellváltáson**: két külön lista dönt két külön kérdésről, hogy egy modell kódoló modell-e (relevancia) és hogy egyáltalán telepíthető-e (bizalmi, biztonsági kontroll), mielőtt a flotta alapértelmezettje lesz.
- **Két helyi modell, feladat szerint választva**: marad egy alapértelmezett modell minden feladatra, de egy routing-config feladattípusonként felülírhatja, ha a hívó nem adott explicit modellt.
- **„Ajánlott modellek" katalógus-nézet**: a modell-katalógus HF-repónként csoportosítva jelenik meg, mért sebességgel, mert a több száz soros lapos lista használhatatlan.
- **Modell-szintű kill switch a helyi LLM-eken**: egyetlen helyi modell kikapcsolható a dashboardról törlés nélkül (rossz kimenet vagy VRAM-hiány esetén); a letiltott modellt sem a router, sem a CLI nem használja, a lista pedig kimondottan jelzi a letiltott állapotot. A kapcsolók akkor is látszanak és működnek, ha az Ollama épp nem fut: a lista ilyenkor a bemért modellekből áll, jól látható „Az Ollama most nem fut" jelzéssel, aktiválás és letöltés nélkül.
- **Szolgáltatók oldal (kártya f1e33cfb): Lokális modell, FreeLLM és Gemini egy tabos oldalban**: a korábbi három külön menüpont (Lokális LLM, FreeAPI LLM, Gemini-hívások) egy "Szolgáltatók" oldalba vonva, tabokkal; a régi oldal-azonosítók 2 hétig redirectelnek az új tabra. A Lokális modell tabon belül Állapot/Katalógus al-tab: az Állapot al-tabon az Állapot után rögtön a telepített modellek listája jön (darabszám és letiltott-szám kiírva, minden soron kapcsolóval és azzal, mely presetek mennek rá), az offload-agresszivitás csúszka marad SZERKESZTHETŐ (ez a valós helyi/online routing küszöb -- minden feladat kap helyi draftot, a csúszka csak azt dönti el, mennyire alapos online ellenőrzés kell hozzá), a régi nehézségi küszöb dropdown törölve (nincs élő hívója), a régi Kategóriák szekció helyén a Feladat-routing szekció mutatja presetenként a be/ki kapcsolót és a hozzárendelt modellt (override vagy alapértelmezett), külön panelen a mindig online kategóriákat és az utolsó kártya-szintű helyi/online döntéseket; a Katalógus al-tabon az ajánlott modellek, a HuggingFace keresés és a gyorsteszt. Az Áttekintés modell-elosztás swimlane-jén a letiltott modell jelvényt kap, a sáv címkéje a Szolgáltatók oldal Lokális modell tabjára visz, a buborék pedig megmondja, miért az a modell kapta a feladatot.
- **VRAM-kapu a helyi-LLM dispatch előtt**: megnézi a GPU tényleges memória-terhelését, és magas terhelésnél nem enged új helyi dispatchet indulni, hanem online-ra terel. A terhelést hiszterézissel méri, tehát egyetlen zajos mintavétel nem billenti át. Ha a mérőeszköz nincs is a gépen, átenged (nincs mit védeni), ha viszont ott van és nem válaszol, visszatart -- kétség esetén online. A terhelést ATTRIBUÁLJA is: a saját, betöltött modellünk memóriáját levonja, és a maradékra, az idegen terhelésre dönt, mert egy puszta százalék nem tudja megkülönböztetni a saját meleg modellünket egy idegen GPU-fogyasztótól. Amíg a saját munkánk tartja a GPU-zárat, a mérés nem is számít idegen terhelésnek.
- **Megosztott instrukció-fájl mint önálló ONLINE-ok**: ha egy kártya terméke olyan fájl, amit utána minden ügynök végrehajt (skill, ügynök-prompt, ütemezett feladat leírása, hook, beállítás-fájl), a helyi-modell útja zárva marad, függetlenül attól, mennyire egyszerűnek látszik a munka. Az indok az, hogy ott a termék próza: egy rossz mondattól semmi nem lesz piros, tehát nincs mögötte teszt, ami elkapná.
- **Lokális-LLM GPU-hangolás mért bizonyítékkal**: az Ollama-szolgáltatás flash-attention és kvantált KV-cache mellett fut, és egy újrafuttatható benchmark-script méri a nyereséget, tehát az állítás ellenőrizhető.
- **Offload-batch mechanikus-első sorrend + Ollama-leállás riasztás**: a napi lokális batch a ténylegesen offloadolható kártyákat veszi előre és kiszűri a blokkoltakat, egy külön guard pedig azonnal Telegramon riaszt, ha a helyi modell-szolgáltatás halott. Upstream nem ismeri.
- **Draft-értesítés a kártya felelősének**: amikor a helyi modell draftja felkerül egy kártyára -- vagy kiderül, hogy draft nem lesz --, a kártya felelőse azonnal kap egy jelzést, hogy még munka közben tudjon róla, ne a végén. Ha a felelős éppen parkolva van, vagy a kártyának nincs felelőse, MikroB kapja, így az értesítés nem vész el csendben.
- **Helyi-LLM modell-elosztás swimlane**: modellenkénti idővonal a helyi LLM hívásairól, feladattípus szerint színezve, KPI-blokkal. Két külön vezérlő: egy csúszka szabja meg, mennyi adat töltődik be (30 perctől 4 óráig), a vízszintes gördítő pedig mindig egy 10 perces ablakot mutat belőle, a jelentől visszafelé. Minden telepített modell kap sávot akkor is, ha az adott ablakban nem futott, és külön jelöli azt a modellt, amelyik már nincs telepítve. Upstream nem ismeri.
- **Teszt-izolált helyi-LLM állapot**: a tesztfuttatás a helyi-LLM scriptek állapotkönyvtárát eldobható könyvtárba tereli, így a suite nem tud az ÉLES használati naplóba írni. Enélkül a worktree-ből futó teszt az állapot-feloldó szabálya miatt a fő telepítés naplóját írta, és a hamis sorok a dashboard grafikonján külön modellként jelentek meg.
- **Mechanikus-reszfeladat draft valós kódbázis-mintával**: egy decomposed reszfeladat (teszt-váz, típusdefiníció, i18n-kulcs, README-bejegyzés) draftja a kártya szövegéből kiolvasott célfájlhoz legközelebbi VALÓS mintafájl kivonatát is megkapja, hogy a stílust ne találja ki; ha nincs ilyen minta, a draft egyáltalán el sem indul.
- **Determinisztikus draft-minőségkapu**: minden helyi draftot egy modellhívás nélküli ellenőrzés néz át posztolás előtt (minimális hossz, nem a kártya szövegének ismétlése, az importjai léteznek a repóban) -- a bukott draft nem kerül kommentbe, nem terhel online átnézést.
- **Reszfeladat-típusonkénti elfogadási-arány mérő és automatikus leállító**: egy 3 napos ablakban típusonként (teszt-váz / i18n-kulcs / README / típusdefiníció) méri a Draft-Review elfogadási arányt, és 30% alatt automatikusan kikapcsolja a draftolást arra a típusra, amíg a mért arány nem javul.
- **Gemini nappali mód**: óránként 5 véletlen időpontban megnézi a GPU-terhelést, és csak alacsony terhelésnél indít egy Gemini-draft kört a meglévő Ghost-feldolgozón keresztül; magas terhelésnél kihagyja a kört. Egy túlterhelt-válasz (HTTP 503) nem fogyasztja el az óránkénti hívás-keretet.

- **Log-jogosultság ellenőrzés és szigorítás**: a `store/` naplófájljait (a forgatott archívumokat is) tulajdonos-only jogosultságra szorítja, és külön meg tudja mondani, melyik fájl lóg ki -- a naplók abból élnek, hogy egyszer csak titkot kezdenek tartalmazni. A szolgáltatásokat indító szkript már eleve szűken hozza létre őket; amit a cron saját héja nyit meg, arra a jelentés külön figyelmeztet.

### Kvóta, terhelés és kontextus-menedzsment

- **Kvóta-kiesés csendje**: kvóta-leálláskor a rendszer nem ismételgeti percenként ugyanazt. A vészmódú Ghost nem próbálgatja a visszatérést, amíg a reset ismert időpontja messze van, az ütemező kimaradás-jelzése pedig időkorláttal megy ki, és az összevont jelzés megmondja, hány ismétlés helyett áll. Ha a reset ideje nem ismert vagy hibás, minden visszaáll a folyamatos ellenőrzésre.

- **Kvóta-menedzsment, két rendszerben**: az 5 órás session-limit figyelése auto-resume-mal a valós reset-időre, plusz egy heti-százalék rendszer egyetlen forrásból, ami küszöbönként előbb az új kártya-dispatchet állítja le, majd olcsóbb modellre vagy lokális draftra tereli a munkát.

- **Kontextus-tömörítés küszöb felső sapkával**: a tömörítés a modell kontextusablakának 75%-ánál indul, DE legfeljebb `COMPACT_MAX_TOKENS` (alapértelmezés 200 000, env-felülírható, pozitív egész-validált) tokennél -- egy 1M-ablakos modellen a sima 75% egy 750k-s, drága és ritkán elért küszöböt adna (mért tömörítés 240-420k tokent olvas vissza), a sapka ezt egy olcsóbb, korábbi triggerre cseréli. Kis ablakos modellen, ahol a 75% már a sapka alatt van, nem változik semmi.
- **CostOps + heti-limit gauge**: havi költség-főkönyv saját dashboard-oldallal, plusz egy heti Claude-limit százalék-mutató, amit egy izolált credential-tárból futó szonda olvas ki automatikusan.
- **Heti-% modell-lépcső, per-ügynök**: ahogy a heti keret fogy, minden szerep-ügynök egy lépcsővel lejjebb lép a modell-létrán a SAJÁT bázisáról, tehát a munka nem áll le, csak olcsóbban fut. A létra egyetlen forrásból jön.
- **Automatikus kontextus-compact a nagy ügynökökön**: egy ütemezett, nulla-token figyelő tömörítést indít azon az ügynökön, aminek a kontextusa a plafon felé nő, mert a költséget az újraolvasott kontextus mennyisége hajtja.
- **Load-brake: PSI-alapú fékezés a flotta-ügynökökön**: hiszterézissel debounce-olt terhelés-állapotgép a rendszer-nyomás alapján, ami cgroup CPU-korláttal fékezi az ügynököket túlterhelésnél, és hibás kiértékelés esetén biztonságos csak-naplózó módra esik vissza, nem állítja le a felügyeletet. A kártyára írt fékezés-jegyzet EPIZÓD-szintű: egy jegyzet a fékezés kezdetén, egy a végén a ciklusszámmal, és közben időkorlátos életjel, a ki-be kapcsolás minden egyes ciklusa helyett. Upstream nem ismeri.
- **Saját kurált memória injektálása session-indításkor, token-kerettel**: a meglévő hibrid kereséssel (FTS5 + vektor + RRF) az ügynök AKTUÁLIS kártyájához relevánsat válogat a saját hot/warm/cold memóriáiból, és egy fix token-kereten belül, adatként (nem utasításként) megjelölve húzza be a session kontextusába. Aktív kártya nélkül nem injektál semmit, hogy ne termeljen zajt. A hot/warm/cold-oldal szigorúan ügynök-scope-olt: egy ügynök sosem látja másik ügynök nem-shared memóriáját, csak a sajátját és a shared tiert. Feature flag mögött (`store/session-memory-inject-agents.json`, `enabled_agents` lista -- hiányzó fájl = mindenkire KI), fullstack-pilot után a teljes flottára élesítve, ügynökönkénti injektált token-mennyiség mérve (`store/session-memory-inject-measurements.jsonl`). Az 5 gate-ügynök (qa, qa2, cybersec, cybersec2, cybered) a shared-tier és a saját kurált szekcióból is ki van véve a szerző-hitelesítésig (`_gate_exclusion` megjegyzés ugyanabban a fájlban); az azonosítás minden élő ügynök hook-parancssorában explicit `--agent <név>` argumentummal megy, nem a session-induláskori cwd-ből levonva, mert egy nem-kanonikus cwd (gate-worktree, élő klón gyökere) a levonást elcsúsztathatná.
- **Determinisztikus tool-megfigyelési napló**: minden kártya-releváns tool-hívásról egy apró, kizárólag-metaadat feljegyzés készül (eszköz neve, sikeresség, fájlút, kártya-azonosító, rövid commit-hash) -- sosem szabad szöveg vagy tool-kimenet. Szigorúan saját ügynök-scope-ú, sosem megosztott. Feature flag mögött (`store/auto-obs-capture-agents.json`, `enabled_agents` lista -- hiányzó/üres lista = mindenkire KI).
- **Tudásgráf hibrid keresés + dispatch-csomag**: `GET /api/kg/search` (FTS5 + nomic embedding + horgony-egyezés, RRF-fúzió, bekorlátozott gráf-kiterjesztés) és `GET /api/kg/for-card/:cardId` (csak strukturált mezőket adó dispatch-csomag), plusz a `store/kg-search.sh` CLI. Az alapértelmezett hatókör mindig a hívó saját projektje + a `_global` partíció; más projekt csomópontja csak kifejezett `project=*`/lista kérésre látszik. Feature flag mögött (`KG_ENABLED`, alapból ON -- Peti döntés 2026-11-07, Telegram 13239, card 70973ca7).
- **Tudásgráf élő gráf-nézet + ügynök-keresési aktivitás napló** (kártya `a1d57d99`): `GET /api/kg/graph?project=&limit=` csomópont+él listát ad vissza (csak id/type/label/project, titok/body mező sosem kerül ki, alapértelmezett sapka `KG_GRAPH_MAX_NODES`=500), hogy egy felhasználó élőben lássa a tudásgráf szerkezetét. Minden `/api/kg/search` és `/api/kg/for-card` hívás egy új, append-only `kg_search_events` táblába ír (ügynök, szerver-idő ms, titok-mintára szkennelt és csonkolt keresőszöveg, talált csomópont-id-k), amit a `GET /api/kg/activity?since=` pollozó végpont szolgál ki a frontend ügynök-szín-kódolt "keresési nyomokhoz" (a halványulási idő `KG_ACTIVITY_FADE_MS`, alapértelmezett 15000 ms, adatbázisból jön, API-n keresztül olvasható). Megtartási sapka (`KG_ACTIVITY_RETENTION_ROWS`) korlátozza a tábla méretét. Frontend: Fron Ted nebula-nézete (`Pair-FE: dcb196f9`), valós adaton fut ettől a végponttól.

### Skill-rendszer

- **Kötött modulterv-sablon**: kitölthető, projekt-független sablon minden modultervhez (cél, F-azonosítós funkciók, adatmodell oszlopokkal és kényszerekkel, állapotgép, beállítások, jogosultságok, API, események, képernyők, élhelyzetek, adott-amikor-akkor elfogadási kritériumok, fázis), a kódhoz mért megvan/részleges/hiányzik jelöléssel.
- **Öntanuló skill-flotta**: seed-skillek (köztük mély kód-elemzők és i18n lint-guard), amiket az ügynökök a visszatérő gate-hibákból tanulva maguk patchelnek.
- **Projekt-agnosztikus skillek**: egyetlen skill sem tartalmazhat projekt- vagy terméknevet, és a szállított ügynök-sablonok sem hardkódolnak telepítés-specifikus abszolút utat (portability-sentinelt használnak, amit az installer old fel).
- **Per-ügynök skill-hozzárendelés**: a skillek kétszintűek, közös (minden ügynök) és célzott (egy ügynök sajátja); egy napi rutin sorolja be az újakat.
- **Kötelező Karpathy-skill az építő ügynököknél**: a `karpathy-guidelines` skill (multica-ai/andrej-karpathy-skills, pinelt commiton) a négy építő ügynökhöz (backend, backend2, backend3, fullstack) rendelve; minden kódolási kártyán kötelező betölteni, és a REVIEW skill-sorában meg kell nevezni.
- **Cybersecurity-Skills Tier-1 vendorolt per-ügynök skillek**: 14 külső biztonsági skill (API-jogosultság, OAuth/JWT, CORS és host-header, SSRF, rate-limit, prompt-injection-detektálás, supply-chain, e-mail-hitelesítés) csak a két biztonsági ügynökhöz vendorolva, rögzített upstream commiton, használati korlátozással; a többi ügynök kontextusát nem terheli.
- **Élő skill-másolat drift-szinkron, változás-alapú riasztással**: egy már futó ügynök saját `.claude/skills/` másolatát semmi nem frissítette egy seed-javítás után, tehát a javítás után is a régi utasításokat olvasta. Egy hatóránként futó eszköz ezt zárja: kizárólag a bizonyíthatóan csak-elavult (egy korábban kiadott verzióval byte-azonos) másolatot szinkronizálja, a kézzel patcheltet soha, és TOCTOU-őrrel átugorja azt, amit közben más írt. Egy FUTÓ ügynök fájába egyáltalán nem ír: a futás tényét a gépen futó tmux-munkamenetekből olvassa, és amit nem tud bizonyítottan parkoltnak látni, azt futónak tekinti -- a kihagyott másolat a következő körben szinkronizál, és a verdikt-sor megnevezi, hány maradt így hátra. A riasztás a diverged **halmaz változására** szól, nem a darabszámára -- egy állandó, jogos eltérés-halmaz különben hatóránként ugyanazt az üzenetet küldené, amit két hét után senki nem olvas.
- **Upstream-drift figyelő, ami egy kártyát gondoz, nem sokat nyit**: naponta egyszer valódi merge dry-runnal megnézi, hogy az upstream oldal elmozdult-e ahhoz képest, amit róla eldöntöttünk, és az eredményt EGYETLEN kanban-kártyán tartja: nyit egyet, ha nincs nyitva, egyébként arra kommentel, és hallgat, amíg a drift nem mozdul. Elérhetetlen upstream esetén nem szólal meg és nem is jegyzi fel, hogy szólt volna.
- **Skill-frontmatter épség-ellenőrzés**: landoláskor átnézi a seed-skillek YAML-fejlécét, és pirosra váltja a landolást lezáratlan blokknál, illetve hiányzó vagy kétszer szereplő `name`/`description` kulcsnál -- egy olvashatatlan fejlécű skill némán kimarad a felkínált skill-készletből.
- **Verziókövetett, nem-terjedő skill-archívum**: a seed-skillek és ügynök-sablonok gyűjteményében nem szereplő globális skillek verziókövetett, auditálható mentése egy, a repón KÍVÜLI, remote nélküli helyi git repóban -- egyirányú (élő másolat -> archívum), nincs automatikus visszaállás, és egy strukturális őr biztosítja, hogy egyetlen telepítő se olvassa.
- **Telepített, de be nem kötött képesség bekötése**: a `code-comprehension` skill és az építő ügynökök CLAUDE.md-je ismerteti a már telepített, de addig sehonnan nem hivatkozott `store/graphify.sh` kódgráf-lekérdezést (callers/callees/blast-radius), hogy a telepített képesség ne maradjon holtan a kártya-leltár szerint senkinek nem szóló eszközként.

### Rendszer-üzemeltetés, self-healing, monitoring

- **WSL-natív üzemeltetés**: cross-platform Node-pin a natív SQLite ABI-hoz, Windows-boot autostart (systemd + linger WSL-en belül), és az installer a szükséges CLI-eszközöket is telepíti.
- **Többrétegű self-healing (befagyás-védelem)**: a channels-session befagyását egymástól független rétegek kapják el, a dashboard in-process monitorától a külön systemd guard-timereken át egy Windows-oldali WSL-watchdogig, tehát akkor is van védelem, ha a dashboard halott.
- **Dashboard API-kivonatoló**: kis helyi szkript, ami a kanban/agent/üzenetsor API-válaszait olvashatóra sűríti (kártya, kommentek, oszlop, ügynökök, függő üzenetek). A tokent maga kezeli, sosem írja ki, és minden rövidítést `...(+N)` jelöl, hogy a hiányzó rész mérete látszódjon.
- **Suite-szemafor**: a teljes mopsion tesztfutásokat flottaszinten kettőre korlátozza, a többi sorba áll. A gép 12 magján három egyidejű futás CPU-éheztetést okoz, amitől a vitest worker-RPC-je időtúllépésbe fut, és a futás nulla teszt-bukás mellett bukik el. A várakozó futás nem néma: `PAUSED-SEMAPHORE`/`RESUMED-SEMAPHORE` jelzést ír a kártyájára, különben a beragadás-figyelő elvenné tőle a munkát. A slot mellé memória-előfeltétel is tartozik: egy futás csak akkor indul el, ha a gépen van elég szabad memória hozzá, különben sorba áll ugyanúgy, mint slothiánynál -- a visszautasítás megnevezi, melyik a kettő közül.
- **Mellékhatás-egészség panel (kártya 2d9c0bb2)**: globális sáv a dashboard tetején (minden oldalon látható, nem oldal-specifikus), ami mellékhatás-fajtánkénti (landolás, gate-dispatch, Telegram-küldés, offload draft, memória-embed, ütemezett feladat) állapotot mutat -- CSAK a 3+ egymást követő hibát elérő, "vöröslő" bejegyzéseket, egészséges állapotban a panel teljesen eltűnik, nem foglal helyet. 30 másodpercenként frissül, függetlenül az aktív oldaltól. A `GET /api/health/effects` kontraktus FE-oldali javaslat, a backend párosított kártyájának (0a527826) megerősítésére vár.
- **Vitest-flake osztályozó**: egy befejezett teszt-futás naplójából megmondja, hogy a nemnulla kilépés valódi hiba-e, vagy a vitest saját, konfigurálhatatlan worker-RPC időtúllépése, amitől a futás nulla bukott teszttel is 1-gyel tér vissza. A kilépési kódot SOHA nem írja át, csak megnevezi, mit lát -- és csak akkor, ha a naplóban egyetlen bukott teszt sincs.
- **Kihagyott-teszt jelentés a futás végén**: egy befejezett teszt-futás után kimondja, hány tesztfájl és hány teszt nem futott le egyáltalán, és ebből mennyi az, ami a beállítatlan adatbázis-környezetváltozóra hivatkozik a kódjában; amit nem tud besorolni, azt külön nevezi meg, nem olvasztja bele. A kilépési kódot nem írja át, és hallgat, ha semmi nem maradt ki. A cél az, hogy egy zöld futás ne olvasódjon bizonyítéknak olyan tesztekről, amelyek el sem indultak.
- **Gépszintű suite-zár a marveen tesztfutásokon**: egyszerre csak egy teljes tesztfutás mehet ezen a gépen, sorba állítva, korlátos várakozással. A privát tesztfa nem kilépő a sorból, csak a futás helyét választja meg, és a feloldott zár-útvonal lekérdezhető a szkripttől.
- **Selftest-felfedezés**: minden `store/*.selftest.sh` és `store/*.selftest.py` automatikusan lefut a suite-ban, felfedezés alapján -- nem kézzel írt wrapperenként. Egy újonnan hozzáadott selftest a landolása pillanatában be van kötve, nincs mit elfelejteni. A ritka kivételt indoklás nevezi meg, és egy teszt kiköti, hogy a kivétel-bejegyzés célja még létezzen. Enélkül a megírt, zöldnek látszó ellenőrzések évekig futhatnak nulla alkalommal.
- **Host-restart-osztályozás + bot-token health-guard**: két read-only watchdog, az egyik megnevezi az előző leállás okát (OOM, poweroff, crash), a másik külön riaszt, ha a channel bot-tokenje lejár vagy visszavonják.
- **GPU crash-loop őr**: egy percenkénti figyelő, ami a boot-hosszakból és a kernel-hibaszövegből felismeri a GPU-passthrough okozta WSL-újraindulási hurkot, leállítja és maszkolja az érintett unitot, és riasztja a tulajdonost. A maszkolást a systemd állapotából ellenőrzi (nem a parancs kilépőkódjából), és ha egy valódi unit-fájl útban van, a kézi utat futtatja le. Az állapotjelzőjét minden körben visszaméri, tehát egy kézi visszakapcsolás után magától eltűnik. A `--restore-hint` kiírja a teljes visszaállító parancsot, mert a puszta `unmask` nem elég.
- **Engedélykérés-felismerés a menü-helyreállítóban**: a session-figyelő megkülönbözteti a beragadt interaktív menüt a Claude Code tool-engedélykérésétől. Menünél továbbra is Escape-et küld, engedélykérésnél viszont egyetlen billentyűt sem nyom -- ott az Escape NEM-et jelentene az operátor nevében --, hanem riaszt, hogy ember döntsön.
- **Token-használat dedup-takarító**: egyszeri, visszaforditható tisztító a `token_usage` tábla kereszt-ügynök duplikátumaira. Alapból csak olvas, és három túlélő-szabályt mér össze ugyanazon az adaton (legkisebb id, legtöbb kitöltött mező, attribúció-biztos), hogy a törlés előtt látszódjon, melyik mit dobna el. Az éles futás minden érintett sort kiment egy visszaállító fájlba, mielőtt bármit törölne.
- **Token-használat napi összesítése**: a token-napló részletes sorai 30 napig maradnak meg, a régebbieket a napi takarítás törlés előtt napi összesítésbe írja (nap, ügynök, modell, projekt szerint), így a hosszú távú fogyasztás visszakereshető marad, az adatbázis pedig nem nő korlátlanul.
- **Feedback-survey kikapcsolása minden ügynök-induláson**: a CLI saját munkamenet-felmérése mid-session felugorhatott és blokkolt minden bejövő forgalmat, amíg valaki kézzel el nem tüntette; a spawn ezt környezeti változóval kikapcsolja.
- **Dedikált infra/üzemeltetés ügynök (DevO)**: külön flotta-ügynök (belső azonosító `fullstack`) frissítés/rollback, landolás, futtatókörnyezet, megfigyelhetőség, ellátási lánc és deploy felelőssel -- a korábbi fullstack-fejlesztői szerep DevOps/SRE-re váltott, ugyanazzal a belső azonosítóval.
- **WSL-interop socket felderítő**: üres vagy halott `WSL_INTEROP` esetén végigpróbálja a `/run/WSL/*_interop` socketeket egy olcsó próbahívással, és az elsőt használja, ami működik -- a GPU-driver-figyelő és a kvóta-alapú gép-leállító ezt hívja meg a Windows `.exe` hívásaik előtt, hogy egy dead socket ne okozzon hamis "törött" riasztást vagy kihagyott leállítást.
- **Flotta-visszaállítás gép-újraindulás után**: egy idempotens, alapból dry-run szkript, ami gép/WSL-újraindulás után felméri az Ollama/GPU állapotot (a GPU crash-loop-maszkot tiszteletben tartva), jelenti a félbeszakadt landolási munkakönyvtárakat, listázza a nem-üres átadási jegyzettel bíró futó ügynököket, és kiírja a terhelés/ügynök-plafon pillanatképét -- egyetlen visszafordítható lépést végez el valóban (`ollama.service` elindítása, ha indokolt és nincs maszkolva), minden mást csak jelent.
- **GPU-driver csendes telepítés (opt-in, admin-oldali kapu)**: a WSL-oldal csak akkor indítja el a Windows-oldali, admin által védett, aláírás-ellenőrzött driver-telepítést, ha a kapcsoló bekapcsolva van, friss jóváhagyás létezik, és a tábla üres (a telepítés egy teljes flotta-leállítással zár); a WSL oldal ekkor sem ad át semmilyen paramétert, csak a pre-regisztrált feladatot indítja el.
- **/tmp inode-őr**: cron (`*/5`) törli a saját tulajdonú, `tmp.*` mintájú `/tmp` könyvtárakat, amelyekben semmi nem változott egy ablakon belül (a `marveen-land.sh --selftest-land-batch` tesztleak-esetére rövidebb ablakkal), riaszt és jelez MikroB-nek, ha az inode-használat a seprés után is magas marad. Más tulajdonú vagy `tmp.*`-on kívüli könyvtárhoz nem ér.

### Frissítés, verziózás, rollback

- **Fork-saját verziójelzés SemVer build-metadatával**: a verzió `X.Y.Z+mikrob.N` alakú, ahol `X.Y.Z` a legmagasabb már beolvasztott upstream verzió és `N` a fork saját számlálója. A `+` szándékos: a kötőjeles pre-release SemVer szerint kisebb lenne az upstream verziónál.
- **Fő verziószám automatikus követése upstream-szinkronnál**: az upstream-szinkron landolás a legmagasabb, már ősként beolvasztott upstream `vX.Y.Z` tag-re állítja a fő verziót, a fork saját `+mikrob.N` számlálóját érintetlenül hagyva.
- **`/api/version` konzisztens verzió+commit pár**: a futó folyamat induláskor egyszer, együtt olvassa be a verziót és a commit-hash-t, hogy a kettő sosem keveredhessen; külön jelzi, ha a lemezen újabb build van, mint amit a folyamat valójában betöltött.
- **Auto-healing update pipeline**: frissítés után health-check futtat a dashboardon, és ha az nem válaszol, magától visszaáll az előző működő verzióra. Upstream nem ismeri.
- **Update-biztonság + recovery**: ff-only pull auto-stash-sel, rollback-pont minden frissítésnél, és egy visszaállító script korábbi ismert-jó verzióra, a `store/` adat érintetlenül hagyásával.
- **Rollback distance-guard**: az automatikus visszaállás megtagadja a célt, ha az nem őse a HEAD-nek, túl messze van, vagy nem tartalmazza a padló-commitot; ilyenkor a jelenlegi verzión marad és értesít.
- **Fa-frissesség-ellenőrző kereséshez**: megmondja, hogy egy checkout le van-e maradva a hivatkozott ágtól, és a keresést közvetlenül a refen tudja lefuttatni a munkafa helyett. Ha a keresés nem tudott érdemben lefutni (feloldhatatlan ref, semmilyen fájlra nem illő útvonal-minta), azt külön állapotként mondja ki, nem „nincs találat”-ként.
- **Modell-alapértelmezés a fallback-lánc primary-jén**: a distribution default megegyezik a fallback-lánc első elemével, hogy egy kvóta-revert ne kerülhessen az alapértelmezés fölé. Tudatos eltérés az upstream-től.
- **Claude Code CLI frissítés-ajánlat**: a Frissítések oldal megméri a telepített és a legfrissebb Claude Code CLI verziót (AVX nélküli gépen a mért AVX-biztos verziót ajánlja a legfrissebb helyett), és egy gombbal, valódi indítási próbával ellenőrzött háttér-telepítést indít -- semmi nem települ a gomb megnyomása nélkül, és a már futó ügynök-sessionök a régi verzión maradnak a következő indításukig.
- **Keepalive-probe unit visszapótlás frissítésnél**: a frissítés észreveszi és pótolja a hiányzó channel-keepalive-probe systemd unit-párt egy meglévő telepítésen, meglévő unit-fájl tartalmát soha nem írja felül.

### Közösségi/upstream átvétel

- **Upstream-frissítés-figyelés, két rétegben**: a dashboard periodikusan összeveti a forkot a felmenő repóval és frissítés-bannert mutat, emellett egy napi Telegram-digest ugyanezt jelenti.
- **Dashboard-frissítés csak gate-elt kötegre**: a Frissítések-oldal mindkét repó-blokkjának gombja (saját fork + upstream) ugyanazt teszi -- a fork saját `origin`-jéről húz és biztonságosan újraindít. A nyers `upstream` remote-ot közvetlenül sosem meregeli: az upstream kódot kizárólag a kötegelt, gate-elt szinkronfolyamat engedi be a `origin`-re.
- **Update-biztos közösségi átvétel + git-repo-watcher**: a nyílt forrású skillek és eszközök átvétele kizárólag additív fork-fájlként történik, sosem felmenő core-fájl szerkesztésével; egy watcher figyeli a bekötött upstream repókat, és futtatható kód változásánál re-gate-et kér, nem frissít magától.
- **Adopt-9 közösségi átvétel + Karpathy kódminőségi alapelvek**: hat doc/skill/index repó a repón kívülre klónozva, napi szinkronnal és registryvel, plusz a négy anti-pitfall kódolási alapelv beépítve a flotta-szabályokba.
- **anthropics/skills per-skill licenc szerinti átvétel**: a hivatalos Anthropic skill-repóban nincs root licenc, minden skill a sajátját hozza, ezért az átvétel skillenként dől el, és az átvettek pinelt hivatkozással vannak vendorolva.
- **Lenny termék- és mérnöki skillpackok**: 26 kurált skill a lenny_skills_plus gyűjteményből (PRD, build-ready spec, problémadefiníció, PR/FAQ, North Star metrika, technológia-értékelés, trade-off, tech-debt, scope-vágás, release, roadmap, UX-teszt, AI-eval, GTM), pinelt commiton vendorolva; a fejlesztő ügynökök kódolás előtt PRD-t írnak új user-facing funkcióhoz.
- **PRD-grilling**: a fejlesztők a megírt PRD-t egy ideiglenes fájlra mentik, és kódolás előtt kérdés-körös interjún (grill-with-docs) viszik át; a feloldott fogalmak a projekt szójegyzékébe, a döntések a döntésnaplóba kerülnek.
- **Emil Kowalski UI-polish és animációs skillek a frontend-ügynököknél**: 11 webes skill (design-engineering alapelvek, animáció-építés és -review, animáció-audit, worst-case adat UI-teszt, mobil/PWA natív érzet, prototípus-változatok, UI-könyvtárválasztás) csak a két frontend-ügynökhöz vendorolva, pinelt commiton.
- **Feature Orchestrator a flottára igazítva**: nagy funkció átgondolása beszélgetésben, majd átadó prompt egy tiszta implementációs sessionnek; a subagent-modell fix, a sign-off a gate-eké, a szállítás landoló scripttel megy.
- **mcp-compressor csak-könyvtár adopció**: a tömörítő N-API modult közvetlenül hívjuk, a sebezhető szerver-út sosem fordul le; pinelt verzió, telepítő-script nélkül, a repón kívül, plusz egy watcher, ami upstream-frissítéskor re-gate-et vált ki.
- **caveman skill vendorolás szűkítve a skills/caveman almappára**: korábban a teljes upstream repó-root volt vendorolva (a BSL-1.1 engine/proxy/Go-bináris tartalommal együtt, miközben a registry MIT-et írt) és a globális skill-index nem is találta meg a SKILL.md-t (egy szinttel beljebb ült). Most csak a tényleg MIT-licencű skills/caveman kerül vendorolásra, a registry license mezője pontos, a nem használt fizetős Cloud-skillek eltűntek a globális listából.
- **Vendorolt skill integritás-ellenőrzés**: megnézi, hogy minden vendorolt skill tartalma tényleg az-e a commit, amit a provenance-jegyzete megnevez. Az eltéréseket nem letiltja, hanem egyszer szentesített alapvonalként rögzíti -- tartalom szerint, nem fájlnév szerint --, és csak az ezen kívüli, új eltérésre szól. A nem ellenőrizhető eset (hiányzó forrás-klón) bukás, nem csend.
- **Beépített repók oldal frissesség-jelzéssel**: dashboard-oldal, ami minden adoptált fejlesztést (repó, vendorolt skill, MCP, eszköz) listáz telepítés-állapottal, és repónként kimondott frissesség-státuszt mutat (naprakész / N frissítés / nem mérhető) az utolsó ellenőrzés dátumával.
- **context7 MCP-szerver**: élő, verzió-pontos könyvtár-dokumentáció remote HTTP MCP-ként bekötve, hogy a válaszok a jelenlegi API-t tükrözzék, ne a modell tanuló-adatát. Csak a karantén-olvasó ügynök hívhatja, a döntés az ügynök típusán múlik és nem a hívás paraméterein, a megadott engedély pedig naplóba kerül -- így egy távoli szerver bármikor változó eszköz-sémája nem tud új kimenő csatornát nyitni.
- **Figyelt-repó registry: a mozgó sha/dátum mezők kiköltöztetve a gitignored állapotfájlba**: a `store/watched-repos.json` manuális review-close-out workflow-ja korábban a `last_sha`/`last_checked_upstream_sha`/`last_checked_at` mezőket a `note` mellé közvetlenül a követett fájlba írta minden review alkalmával, ami a megosztott fő klónt tartósan dirty-n tartotta és blokkolta a fast-forwardot (ugyanaz a hibaosztály, amit a 197947ae kártya már megoldott a napi automata szinkronra). A mozgó mezők most a `store/watched-repos-state.json`-ban élnek, a követett fájl csak a `note`-ot és a stabil konfigurációt tartja; minden olvasó (git-repo-watcher.sh, external-repos-sync.sh, integrated-repos.ts) az állapotfájlból olvas, a követett fájl értéke csak fallback. A manuális review-close-outhoz `store/watched-repos-record-review.sh` írja az állapotfájlt (és opcionálisan fűzi a note-ot), git-commit nélkül.
- **Figyelt-repó last_sha hex-validálás git-opció-injekció ellen**: a watched-repos állapotfájlból érkező sha-k hex-formátum nélkül opció-alakú git-argumentumot (`--output=...`) tudtak volna becsempészni; most mindhárom belépési pont (a manuális review-író script, a watcher, a dashboard upstream-behind endpoint) szigorú hex-mintára szűr, az érvénytelen értéket elutasítja, és a git-hívásokban is `--end-of-options` zárja le a sha-pozíciót.
- **pipx-adoptálások PyPI verzió-figyelése**: a git-klón nélküli, pipx-szel telepített átvételek (nincs mit fetch-elni) napi PyPI verzió-összevetést kapnak a pinnelt verzióval; eltérésnél jelez, sosem bump-ol automatikusan.
- **Figyelt-repó frissesség minden napi nézésnél rögzítve**: a watcher korábban csak kiírta a NOCHANGE/CHANGED eredményt, a "mikor néztük utoljára" dátumot nem mentette el egy változatlan vagy felülvizsgálatra jelölt bejegyzésnél -- most minden valódi ellenőrzés (egyezés, felülvizsgálatra jelölt kód, el nem fogadott fast-forward) frissíti ezt a dátumot, a jóváhagyott sha-pin viszont csak az automatikus (szöveges) fast-forwardnál mozdul.
- **agent-id-header generált CLAUDE.md-példa argv-token-mentesen**: upstream a curl header-argumentumába tette magát a token-olvasást, ami a folyamat parancssorán (`/proc/<pid>/cmdline`) kiszivárogtatja -- a fork a saját, mindenhol használt mintáját követi (`printf ... | curl -H @-`, token stdinen).
- **Háttérfeladat csatorna-env izoláció**: egy háttérfeladat tmux-sessionje sosem kapja meg a csatorna-bot-tokeneket és a csatorna-állapot-könyvtár változókat, még ha a dashboard-folyamat saját környezete valahogy hordozná is őket -- a checkout `.claude/settings.json`-je máskülönben aktiválná a csatorna-plugint a háttérfeladatban, ami a fő ügynök pollerét "elavultnak" nézve leállítaná.
- **affaan-m/ECC skillek szerepenkénti vendorolása**: 15 skill (biztonsági audit és MCP-függőség-felülvizsgálat, TDD-munkaciklus és commit-előtti ellenőrzés, kutatás-előbb, API-tervezés, DB-migráció, Postgres-minták, ADR, hexagonális architektúra, kontextus-büdzsé, e2e-teszt-lefedettség és böngésző-QA) pinelt forrásból, csak a `name`+`description` frontmatterrel és a mozgó hivatkozásoktól megtisztítva, a biztonsági, mérnöki és QA szerep-ügynökökhöz telepítve.

### Csatorna-integráció (Telegram) és titokkezelés

- **Kimenő-szöveg kapu a role-ügynökökön**: a helyesírás-ellenőrző kapu a szerep-ügynökök Bash-ből küldött Telegram-üzeneteit is átvizsgálja (ékezet, gondolatjel, névszabály). Kill-switch mögött, alapértelmezetten kikapcsolva.
- **Telegram chat_id szerződés-őr**: teszt, ami kikényszeríti, hogy minden Telegram-recept valós chat ID-t adjon a `reply` toolnak. A `chat_id: 0` alak sosem működött, mégis több recept használta. Ugyanez a teszt oldja fel a ténylegesen betöltött plugin-másolatot, és bukik, ha abból hiányzik a fork-lokális `buttons` paraméter.
- **Telegram `buttons` fork-patch**: a `reply` tool koppintható inline gombjai fork-lokális szerkesztés a plugin forrásában, újraalkalmazható patch-készletként verziózva. Minden plugin-frissítés és friss telepítés után újra kell futtatni, különben a gombok némán eltűnnek; elmozdult horgonynál megtagadja az írást ahelyett, hogy félig alkalmazna.
- **MCP-titkok a vaultból, kapcsolódáskor feloldva**: az MCP-bejegyzések nem hordoznak élő kulcsot, és a titok környezeti változóba sem kerül; egy helper adja vissza a fejlécet minden kapcsolódáskor.
- **Gemini API kulcs (bring-your-own-key)**: opcionális, felhasználó-adta Gemini kulcs a dashboard beállításai közt, titkosított tárolással és mentés előtti probe-validációval; a nyers kulcs sosem jut kliensre, logba vagy URL-be.
- **Kimenő-szöveg kapu**: hook a fő ügynök saját küldésein, ami elfogja a hiányzó magyar ékezetet, az em dasht, a dupla kötőjelet, a homoglifákat és egy lokális, repón kívüli szabályfájlból töltött névszűrőt. A szabályfájl magánszemély nevét tartalmazza, ezért sosem kerül a repóba.
- **Név-szabály admin felület**: a kimenő-szöveg kapu név/kifejezés-szűrőjét a dashboard Biztonság paneljéről lehet szerkeszteni (felvétel pontos szövegként vagy regexként, törlés, a kapu három állapotának kimondása). A mentés előtt ugyanaz a Python motor ellenőrzi a mintát, amelyik a kaput is futtatja, mert egy le nem forduló minta nem zárná be a kaput, hanem CSENDBEN kikapcsolná; a szabályfájl 0600 marad, és a minták sosem kerülnek naplóba.
- **Titkok fájlreferenciával az ágens-indító parancsban**: egy provider- vagy BYO-kulcs nem szövegként utazik az ágenst indító tmux-parancsban, hanem egy privát, csak-tulajdonosnak olvasható fájlba kerül, és a parancs csak egy shell-hivatkozást hordoz rá. A titok így nem olvasható ki a folyamatlistából, amíg az indító shell él, és leállításnál törlődik.
- **Titok-őr az átiratokban**: napi, csak olvasó ellenőrzés, ami a session-átiratokban, a file-history pillanatképekben, a scratchpad-könyvtárakban és a naplókban keresi az ismert hitelesítő-alakokat (Anthropic setup token, API- és admin-kulcs, GitHub, Telegram, AWS, OpenAI, Slack, Google, Stripe, PEM), továbbá a saját titkaink (dashboard-token, OAuth-token, .env, store/secrets) pontos értékét is, és jelzi, ha egy titokfájl másolata rossz helyen áll. Csak fájlnevet és darabszámot ír ki, értéket soha; beépített ismert-pozitív kontrollal, és bármilyen vak ágon (hibás beállítás, elbukó kanári, kivétel, hiányos futás, a dashboard-token betöltése nem sikerült) vak futás helyett hangosan hibázik és szól Telegramon, lelet miatt pedig csak új vagy megnőtt lelet esetén; a tömörített naplókat (gz, bz2, xz) kicsomagolva nézi át, a nem olvasható archívum vak futásnak számít; a store/secrets alatt a pontfájlokat és az almappákat is beolvassa; külön napi frissesség-ellenőrzés jelzi, ha az őr nem fejeződik be (hiányzó állapotfájlnál is). A tisztítási eljárás (előbb rotáció, utána maszkolás a helyén) dokumentált.

### Egyéb termék/dashboard-funkció

- **Élő terhelés oldal (korábban "LLM monitor", átnevezve kártya f1e33cfb-vel)**: a Statisztikák menü oldala, tetején a GPU-kihasználtsági spektrum (élő hullámforma GPU%/VRAM/aktív feladat + utolsó generálás, áthelyezve az Áttekintésről) és a lokális LLM modell-elosztási úszósáv (ugyanonnan áthelyezve, az eredeti "ALATT" elrendezéssel), alattuk a választott időablakra (1 óra – 7 nap) a feladat-idővonal ügynökönként (valós indulás és időtartam szerint elhelyezett, kategória-színű blokkok, kattintásra részletpanel), a KPI-sor (aktív modellek, feladatok és sikertelenek száma, átlagos feladat-idő, összes kérés, hibaarány), a terhelés-idősor és a modellhasználat táblázata. A `/api/task-events` és `/api/task-summary` végpontokból dolgozik, és kimondja, mely sávok tudnak blokkot rajzolni. Az Áttekintésen a két teljes widget helyén egy karcsú "LLM ma" csempe maradt (GPU foglalt/üresjárat + VRAM, mai napi helyi hívásszám, Részletek-link ide) -- az R1 backend-végpont landolása után ugyanez a csempe a helyi-csak számot a teljes lánc (FreeLLM/local/online) számaira váltja.
- **Publikus fleet-digest endpoint** (`GET /api/public-digest`): szándékosan unauth, read-only státusz-végpont, ami csak nem azonosító aggregált adatot ad, és bármely hibára fail-closed minimális választ.
- **Per-kontakt kommunikációs kalibráció**: egy ügynök gépi olvasható profil alapján igazíthatja a kommunikációt egy visszatérő emberi kontaktushoz (nyelv, verbozitás, tiltott fordulatok, fogalom-tudásgráf), amit a beszélgetési jelekből frissít.
- **Server-oldali brand-bake**: a konfigurált márkanév már az első paintbe be van sütve a címsor- és oldalsáv-slotokba, tehát sosem villan fel és nem ragad be cache-elt default.
- **Side-effect health board backend** (`GET /api/health/effects`, kártya 0a527826, Pair-FE 2d9c0bb2): egy health-sor minden mellékhatás-fajtára (landolás, Telegram-küldés, offload-draft, ütemezett feladat, memória-embedding), piros 3 egymást követő hiba után. Meglévő naplókra/táblákra épül (land-runs.jsonl, task_runs, telegram_outbox, offload-attempts.json, memories.embedding), nincs új instrumentáció. Additív, `store/health-effects-enabled.json` kapcsolóval alapból KI, amíg a kártya gate-elve nincs.


### Dokumentáció-index

| Funkció | Lap |
|---------|-----|
| Heartbeat + fokozatos autonómia | [docs/heartbeat-autonomy.md](docs/heartbeat-autonomy.md) |
| Memória-rendszer (FTS5 + vektor + RRF) | [docs/memory-system.md](docs/memory-system.md) |
| Kanban (auto-breakdown, swimlane, WIP-limit, card-aging) | [docs/kanban.md](docs/kanban.md) |
| Ügynök-flotta + inter-agent | [docs/agent-fleet.md](docs/agent-fleet.md) |
| Föderáció (több példány összekötése, dashboard-menüvel) | [docs/federation.md](docs/federation.md) |
| Skill-factory (öntanulás) | [docs/skill-factory.md](docs/skill-factory.md) |
| Channels (Telegram / Slack / Discord) | [docs/channels.md](docs/channels.md) |
| Printing-press CLI-k | [docs/printing-press-cli.md](docs/printing-press-cli.md) |
| Skool CLI | [docs/skool-cli.md](docs/skool-cli.md) |
| connectors.hu | [docs/connectors-hu.md](docs/connectors-hu.md) |
| Vault & titkosítás | [docs/vault.md](docs/vault.md) |
| Dream-engine | [docs/dream-engine.md](docs/dream-engine.md) |
| Háttér-feladatok | [docs/background-tasks.md](docs/background-tasks.md) |
| Ütemezett feladatok | [docs/scheduled-tasks.md](docs/scheduled-tasks.md) |
| Költöztetés (másik gépre) | [docs/MIGRATION.md](docs/MIGRATION.md) |
| Beszélgetés-folytonosság | [docs/conversation-continuity.md](docs/conversation-continuity.md) |
| Channel reply-guard | [docs/channel-reply-guard.md](docs/channel-reply-guard.md) |
| Bash egress-kapu | [docs/bash-egress-guard.md](docs/bash-egress-guard.md) |
| Telegram haladásjelző | [docs/telegram-progress-indicator.md](docs/telegram-progress-indicator.md) |
| Slack haladásjelző | [docs/slack-progress-indicator.md](docs/slack-progress-indicator.md) |
| Új asszisztens onboarding | [docs/onboarding-uj-asszisztens.md](docs/onboarding-uj-asszisztens.md) |
| Konfiguráció-referencia | [docs/config-reference.md](docs/config-reference.md) |
| Dashboard belépés — visszaút, vészhelyzeti reset | [docs/dashboard-auth-recovery.md](docs/dashboard-auth-recovery.md) |
| Flotta migráció (export / import másik gépre) | [docs/flotta-migracio.md](docs/flotta-migracio.md) |
| Google Docs helper | [docs/google-docs.md](docs/google-docs.md) |
| Ötletláda | [docs/ideabox.md](docs/ideabox.md) |
| Proaktív hírszerző (intel registry) | [docs/intel-registry.md](docs/intel-registry.md) |
| Kutatás oldal | [docs/kutatas.md](docs/kutatas.md) |
| Beragadás-történet (stuck_incidents, ledger vs. történet) | [docs/stuck-incidents.md](docs/stuck-incidents.md) |
| Dashboard mobilon (Tailscale, PWA) | [docs/mobil-dashboard.md](docs/mobil-dashboard.md) |
| Napló — Audit idővonal | [docs/naplo-audit.md](docs/naplo-audit.md) |
| Tippek, trükkök | [docs/tippek-trukkok.md](docs/tippek-trukkok.md) |
| Token Usage Monitor | [docs/token-usage.md](docs/token-usage.md) |
| Hangüzenetek (per-agent voice) | [docs/voice.md](docs/voice.md) |
| Archivált kártyák | [docs/archivalt-kartyak.md](docs/archivalt-kartyak.md) |

> A fork emellett követi a felmenő Marveen kiadásait is. Legutóbb integrálva: **v1.31.0** (2026-08-07).

## Upstream-owned vs fork-owned fájlok

Kártya `641aca3f` (Peti weekly-stop kivétel, MikroB-dispatch), újramérve `eba65f46`-ban. A cél: egy jövőbeli `git merge upstream/develop` **NULLA konfliktust** adjon az upstream-owned fájlokon. Mielőtt bármit mozgatnánk, egy valódi `git merge --no-commit --no-ff upstream/develop` dry-run-nal (eldobható worktree) MÉRVE lett a tényleges konfliktus-felület — lásd a `src/__tests__/fork-upstream-conflict-guard.test.ts` guard-tesztet, ami ugyanezt a mérést automatizálja -- a HÁLÓZATFÜGGŐ fele (élő `upstream` fetch + valódi merge dry-run) 2026-09-06 óta nem a landolási kapuban fut, hanem a `fork-upstream-drift-watch` napi ütemezett feladatban (kártyák `99c2eb09`, `5da60b85`, `a1ce8952`); a szerkezeti állítások változatlanul minden landoláskor futnak. **A cél 2026-08-14 és 2026-08-17 között teljesült** a `web/` fájlokra (kártya `241532d8`): a guard ZÖLD volt, valódi, ARMED merge dry-runnal. **2026-08-17-én ÚJRA MEGDŐLT (kártya `b91f11d8`)** -- lásd a `web/app.js` bekezdés végén a friss mérést. A guard ugyanígy pirosra vált, ha bárki visszaír fork-kódot egy megosztott upstream-függvénybe.

- **Fork-owned (csak nálunk létezik, upstream sosem nyúl hozzá)**: `CLAUDE.md`, `scripts/hooks/*.py` (guard-hookok), `seed-agents/`, `seed-skills/`, `store/*.sh` (operatív scriptek), `recovery-prev-version.sh`, `docs/*` fork-specifikus fájljai, `scripts/install-guard-timers.sh`, `scripts/install-wsl-watchdog.sh`, `scripts/startup.sh`, `scripts/dashboard-watchdog.sh`, `scripts/wsl-liveness-probe.sh`, `scripts/token-health-guard.sh`, `scripts/assert-npm-package-manager.mjs`, `web/fork-*.js` (fork-overlay scriptek) (476 fájl a jelen mérésnél — sosem szerepel egy upstream diffben, tehát ütközni sem tud).
- **Megosztott, VALÓDI merge-gondosságot igénylő fájlok (mindkét oldal aktívan írja)**: a mérés szerint jelenleg `install-linux.sh`, `install-macos.sh`, `package.json`/`package-lock.json`, `scripts/channels.sh`, `scripts/launchd-unit.sh`, `scripts/start.sh`, `src/web.ts`, `src/web/agent-process.ts`, `src/web/agent-scaffold.ts`, `src/web/heartbeat-agent-scaffold.ts`, `src/web/routes/agents.ts`, néhány `src/__tests__/*` fájl. Ezek közül **`install-linux.sh`-nak van valódi, dokumentált tartalmi divergenciája** (seed-fleet-agents + guard-hook + `MARVEEN_INSTALL_DIR` portability-sentinel réteg, lásd a v1.28.0-integráció kártyáját `3aa02ac6`) — ez marad kézi cherry-pick-kel kezelve, overlay-be nem szervezhető ki (a telepítő egyetlen shell-script, nem moduláris).
- **`web/app.js` -- a NULLA-konfliktus állítás 2026-08-13-án MEGDŐLT, 2026-08-14-én HELYREÁLLT (kártyák `eba65f46` -> `241532d8`).** A guard-teszt pontosan azt tette, amiért megírtuk: pirosra váltott, MIELŐTT egy valódi merge bárkit meglepett volna. A mért ok nem szomszédos beszúrás volt, hanem **háromutas divergencia UGYANAZON a megosztott függvényen**: a fork LECSERÉLTE a `loadUpdates()`-et (78 sor -> 27 soros diszpécser a két-repós nézetre: upstream Marveen + fork MikroB), miközben upstream ugyanezt a függvényt bővítette (#963, `renderUpdatesVersion`). Segédfüggvények kiszervezése ezt NEM oldotta volna fel -- a divergencia magában a függvényben volt. **A megoldás egy valódi overlay-seam:** a `loadUpdates()` a `web/app.js`-ben bájtra az upstream változata (a splice mindkét oldalán azonos kontextussal ellenőrizve), a fork renderelője pedig átkerült a `web/fork-updates.js`-be, ami az `app.js` UTÁN töltődik és egyetlen explicit `window.loadUpdates = forkLoadUpdates` sorral írja felül a globálist (az `app.js` mindhárom hívási helye minősítetlen `loadUpdates()` hivatkozás, tehát híváskor a globálisra oldódik). Mérve: a merge dry-run a `web/app.js`-t MÁR NEM hozza konfliktusként (merge-base `1f2c2c0`, upstream `aefa693`), a guard ARMED állapotban zöld. **Két dolog szándékosan KIMARADT ebből a kártyából:** a `handleRepoInstallClick()` az `app.js`-ben maradt (fork-only, nem ütközik, mozgatása öncélú diff lenne), és az upstream `renderUpdatesVersion` (+ a `window._updatesStatus` beállítása a `loadUpdates`-ből) NINCS beportolva a fork renderelőjébe -- az user-látható változás, saját kártyát érdemel, nem egy olyan refaktor belsejét, aminek épp az az állítása, hogy a viselkedés változatlan. **Ismert következmény:** az `app.js`-ben maradt upstream `loadUpdates()` itt holt kód, és el is szállna, ha valaha lefutna (a fork `index.html`-je az upstream `#updatesCommitList` konténerét `#updatesRepos`-ra cserélte) -- ha a `fork-updates.js` nem töltődik be, a Frissítések-oldal törik, nem degradálódik. Ugyanaz a hibamód, mint magáé az `app.js`-é.
  **2026-08-17 ÚJRA-MÉRÉS (kártya `b91f11d8`, ugyanaz a dry-run módszer):** a guard ismét PIROS a `web/app.js`-en. Merge-base változatlanul `1f2c2c0`; a fork **121 commitot** adott az `app.js`-hez a merge-base óta (a moduralizáció folytatódott, a fájl mostanra **785 sorra** apadt -- a `241532d8`-nál mért állapot óta tovább zsugorodott), upstream **3 commitot**: a már ismert és ELINTÉZETT `#963` (`loadUpdates`/`renderUpdatesVersion`, lásd fent -- ez a fájlban byte-azonos maradt upstream-mel, NEM ez okozza az új ütközést) mellett **két ÚJ**, eddig nem vizsgált: `#877` (`createCardEl` -- kártya-mozgatás `actor` mezője, self-pickup echo elleni védelem) és `#955` (context-guard idle-flush + config PUT kulcs-validáció). Mindkettő olyan függvényt bővít, amit a fork időközben KISZERVEZETT egy `app-*.js` szeletbe -- ugyanaz a mintázat, mint a `loadUpdates()`-nél, csak eggyel korábban elkapva (a `createCardEl`/context-guard kód jelenleg SEHOL nem szerepel szó szerint a fork `app.js`-ében, `grep` szerint). **A konfliktus MÉRETE is megváltozott a mechanizmus miatt, nem csak a darabszáma:** git a hiányzó közös kontextus miatt a fájl közepét (660--11704. sor a merge-worktree-ben, konfliktus-jelölőkkel felfújva) EGYETLEN óriás hunk-ként jelzi, ami a tényleges, egyenkénti eltérési pontokat elfedi -- a `#877`/`#955` azonosítása a fenti upstream-commit-listából jött, NEM a hunk kézi átolvasásából (ami ekkora méretnél nem praktikus). **Ez a kártya (`b91f11d8`) SZÁNDÉKOSAN nem old fel semmit** -- a `loadUpdates()`-mintájú overlay-seam-fix minden egyes érintett függvényre saját vizsgálatot és döntést igényel (1b. munkavégzési szabály: architekturális döntés, plan-grilling szükséges dispatch előtt), a teljes egyeztetés terjedelme a mért arány (121 fork commit vs 3 upstream commit, egyetlen ~11000 soros felfújt hunk) miatt jóval túlnő egy NORMAL kártya keretén. Javaslat: a moduralizációs epic gazdája (Fron Ted / a `241532d8` család) vegye fel önálló al-feladatként `#877`-et és `#955`-öt, és mostantól minden ÚJ, `web/app.js`-t érintő upstream commitot egyenként, a landolása után röviddel kezeljen (ne várjon a következő nagy újramérésre) -- a mostani felhalmozódás pont abból jött, hogy a `241532d8` óta senki nem nézte meg egyenként a 3 upstream commitot.
- **A guard őrzött fájllistája KÉZZEL karbantartott, és alulmér.** A `fork-upstream-conflict-guard.test.ts` négy `web/` fájlt néz; ugyanaz a dry-run **három további** ütköző fájlt hoz, amit senki nem figyel: `src/model-fallback.ts`, `src/__tests__/model-fallback.test.ts`, `src/web/update-checker.ts`. Ezek közül a `src/model-fallback.ts` **viselkedés-kritikus**: a fork SZÁNDÉKOSAN kivette az `upgrade to increase your usage limit` mintát a kvóta-detektor regexéből (2026-06-30, false positive -- a Claude Code minden friss panelben kiírja ezt slash-parancs tippként, így a frissen bootolt ügynökök limitesnek látszottak és feleslegesen downgrade-elődtek volna), upstream viszont visszatette, ÉS hozzávett egy valódi új variánst (`session limit`, 2026-08-08). Helyes feloldás: upstream `session limit` kiegészítése ÁTVÉVE, a fork `/upgrade`-eltávolítása MEGTARTVA -- egy vak "theirs" itt flotta-szintű false positive-ot hozna vissza. **ELINTÉZVE (kártya `f085fd44`, 2026-08-14):** (1) a divergencia feloldva a fenti szabály szerint a `src/model-fallback.ts`-ben, és a két fél EGYÜTT ki van pinnelve egy tesztben (`keeps BOTH halves of the fork/upstream resolution at once`) -- egy jövőbeli, egyik oldalt teljesen átvevő merge pirosra vált, nem csendben szállít; a `session limit` átvétele nem kozmetika: a `You hit your session limit ∙ resets 5:50pm` bannert semmi más minta nem fogta, tehát egy valóban limites ügynök egészségesnek látszott. (2) A guard már NEM kézi négyes listát néz: a **teljes** ütköző halmazt vizsgálja, és minden ütköző fájlnak szerepelnie kell vagy a nulla-konfliktus listán, vagy az `ACKNOWLEDGED_CONFLICTS` térképen a **leírt feloldási szabályával** együtt -- egy új, senki által nem gondozott ütközési hely azonnal piros. **A mentesítés a TARTALOMHOZ kötődik, nem a fájlnévhez** (kártya `a1d613e3`, Cybersec msg 19105): minden szabály mellett ott van az `ACKNOWLEDGED_UPSTREAM_BLOBS`-ban az az upstream blob-sha, ami ellen megírták, és ha az upstream oldal azóta megmozdult, a kapu ÚJRA blokkol (`stale` verdikt) és friss döntést kér. Enélkül a mentesítés végleges volt: ugyanabban a fájlban bármilyen KÉSŐBBI, más ütközés csendben átment -- például a `src/__tests__/installer-start-and-fallback.test.ts`-ben, ami maga egy őr-teszt az installer megszakításáról. A horgony típusa kikényszeríti, hogy minden szabályhoz tartozzon sha és fordítva (fordítási hiba, nem csendes elcsúszás). A három fájl feloldási szabálya ott van bevezetve (a `src/web/update-checker.ts`-nél mérve: a fork többrepós aggregát szerkezetét tartjuk, és upstream új egy-eredményes feature-jeit -- pl. a futó verzió a fejlécben, `aefa693` -- egyenként portoljuk rá).
- **`web/style.css` -- a NULLA-konfliktus állítás 2026-09-01-én megdőlt (heartbeat-reconciliation, kártya `0f7f7fe9` landolása előtt mérve).** Egyetlen hunk, mindkét oldal tisztán additív ugyanazon beszúrási ponton: a fork `.agent-hud*` szabályokat adott (per-agent élő HUD, kártya `f07c5b7c`), upstream `.agent-ctx-badge` szabályokat (kontextusablak-jelvény az Agents rácson). Eltérő class-nevek, eltérő funkció, egyik sem hivatkozik/írja felül a másikat -- nem szemantikus ütközés, csak szomszédos beszúrás. **Feloldás:** mindkét blokk megtartva, `ACKNOWLEDGED_CONFLICTS`-ba került (a `web/app.js`-mintát követve), kikerült a `GUARDED_FILES` listáról.
- **`web/lang/en.js` + `web/lang/hu.js` -- a NULLA-konfliktus állítás 2026-09-04-én megdőlt (kártya `368b77f7`, URGENT: minden marveen-landolást blokkolt), ÉS 2026-11-26-ON MEGFORDULT (kártya `ee132dfc`, fork-overlay pilot item 2) -- lásd a bekezdés VÉGÉT az aktuális állapotért, a többi megmaradt a történeti indoklásért.** Ugyanaz a minta, mint a `web/style.css`-nél, csak nagyobb léptékben: mindkét oldal tisztán additív ugyanazon a beszúrási ponton. **Kulcs-szinten mérve** (nem sor-szinten): a merge-base-en 1590 kulcs, a fork **+516**-ot adott (köztük a kimenő-kapu `names.*` szabály-UI-ja, kártya `98dbbcc9`), az upstream **+27**-et (`auth.bridge.err.*`, BRIDGEHU813 `#1170`), a két halmaz **NULLA kulcson ütközik**, és **egyik oldal sem törölt** semmit. A konfliktus tehát textuális, nem szemantikus. **2026-09-04-es feloldás (akkor):** mindkét blokk megtartva, `ACKNOWLEDGED_CONFLICTS`-ba került, kikerült a `GUARDED_FILES` listáról. **Az overlay-kiemelés akkor megfontolva és ELVETVE** (a guard hibaüzenete kérte): a fork a 2106 kulcsból 516-ot birtokol (24,5%), tehát az overlay valódi szétvágás lenne, és az ellenérv a tooling -- az i18n kulcs-beszúró útnak tudnia kellene, melyik fájlba tartozik egy kulcs, és ezt a forkot már egyszer megharapta egy rossz helyre író beszúró szkript. Egy nulla-kulcsütközésű unió egyetlen merge-döntésbe kerül; egy kétfájlos elrendezés egy loader-változásba és minden új kulcsnál egy állandó helyességi kérdésbe. "Újra kell nézni, ha az ütközések száma valaha nem nulla" -- ez a feltétel 2026-11-26-ra bekövetkezett (a kulcsarány 516/2106 = 24,5%-ról 978/2970 = 33%-ra nőtt, lásd lent), és a kártya `ee132dfc` (Peti jóváhagyása, Telegram 14539/14542) ÚJRA döntött, ELLENTÉTES irányban, mert a tooling-ellenérv időközben megszűnt (`langHasKey`/`langSource` helper + a `lang-overlay-pilot-zero-drift.test.ts` pin kezeli a kulcs-elhelyezést strukturálisan, nem kézi beszúró szkripttel).

  **AKTUÁLIS ÁLLAPOT (2026-11-26, kártya `ee132dfc` item 2, merge-base `6b457343`):** `hu.js`/`en.js` VISSZA van állítva a merge-base szövegére (mínusz a 48 kulcs/nyelv, amit a fork már egyáltalán nem hordoz), a fork-only és fork-felülíró kulcsok (978/nyelv) átkerültek a `web/lang/fork-hu.js` / `fork-en.js` fájlokba, `Object.assign`-nal a `web/index.html`-ben a bázis UTÁN betöltve. **Mérve:** `hu.js` diffje a merge-base-hez képest 1015 beszúrás / 91 törlésről **15 beszúrás / 49 törlésre** csökkent (ugyanez `en.js`-nél). KIVÉTEL, 9 kulcs (8 `activity.*` beszúrás + 1 felülírás, `activity.tooltip.mode`): szándékosan a bázisban maradt, nem az overlay-ben, mert az `ACKNOWLEDGED_FORK_ANCHORS['web/lang/hu.js']` (lásd fent, `src/fork-upstream/acknowledged-conflicts.ts`) az `activity.page_title` kulcs FIZIKAI jelenlétét figyeli `hu.js`-ben (MikroB 2026-09-04-es döntése) -- az overlay-be mozgatás hamis "upstream visszahozta az Activity oldalt" riasztást váltana ki. Nulla-drift bizonyíték: `src/__tests__/lang-overlay-pilot-zero-drift.test.ts` (fixture-snapshot a split előtti valós szótárról, vm-mergelt ellenőrzés, mutáció-tesztelt). A `src/web/routes/static.ts` `/lang/` allowlistje bővült a két új overlay-fájllal.
  **A `GUARDED_FILES` lista ezzel ÜRESSÉ vált**, és ez valós állapot, nem hiányosság: minden valaha ott szereplő fájlt a szigorúbb „minden ütköző fájlnak legyen leírt feloldási szabálya" ellenőrzés figyel. Hogy ez ne váljon csendben vakká, a guard mostantól külön állítja, hogy minden egykori `GUARDED_FILES`-tag ma is szerepel az `ACKNOWLEDGED_CONFLICTS`-ban ÉS a blob-pin térképen -- így egyetlen sor törlésével nem lehet egy fájlt mindkét listáról egyszerre eltüntetni.
- **Konvenció ÚJ fork-feature-ökre a `web/`-ben (mostantól)**: minden ÚJ, a meglévő upstream-függvényektől független fork-funkció saját `web/fork-<név>.js` fájlba kerül, külön `<script>`-taggel a `web/index.html`-ben (a plain-script világ valódi overlay-formája) -- a meglévő interleaved kód visszamenőleg NEM kerül kiszervezésre (kockázat/haszon rossz), de az új kód innentől ténylegesen elkülönül. A kiszolgálás EGY prefix-szabály (`src/web/routes/static.ts`): a `/fork-*.js` út alakra van engedélyezve (`fork-<kisbetűs-név>.js`, ami nem enged elválasztót, tehát traversalt sem), így a KÖVETKEZŐ overlayhez már nem kell route-módosítás. Nincs `cacheSeconds`: ezek az URL-ek nincsenek verziózva mint az `/app.js`, ezért ETag-gel revalidálnak és nem tudnak beragadni.

## Öntanulás & Seed-ek

Az ügynökök automatikusan tanulnak a munkájukból: komplex feladat vagy hiba-recovery után újrahasznosítható skill-t (receptet) írnak maguknak, a meglévőket pedig célzottan patch-elik. A skillek token-hatékonyan, 3 szinten töltődnek (progressive disclosure). A flotta-szintű skillek és ütemezett feladatok a `seed-skills/` és `seed-scheduled-tasks/` mappából terjednek minden telepítésre (idempotens: a meglévő testreszabást nem írja felül) — a fork saját seed-fleet-agents/ (T Eszter perszóna + skillek) is ugyanígy verziókövetett és reseed-durable.

→ **Részletek:** [docs/skill-factory.md](docs/skill-factory.md)

## Architektúra

- **Memória rendszer** — SQLite, hot/warm/cold tier, hibrid keresés (FTS5 + vektor), napi napló
- **Kanban** — SQLite (`kanban_cards`, `kanban_comments`), parent/child bontás, esemény-audit
- **Heartbeat monitor** — csendes háttérellenőrzés (naptár, email, kanban, kvóta, beragadás)
- **Web dashboard** — admin felület a memória/kanban/ügynök/ütemezés/Vault kezeléséhez
- **Inter-agent kommunikáció** — ügynökök közötti üzenetsor

## Telepítés (ebből a forkból: `R4CK/mikrob`)

Ez a fork saját telepítendő — NEM a felmenő `Szotasz/marveen`.

### macOS / Linux

```bash
git clone https://github.com/R4CK/mikrob.git
cd mikrob
./install.sh
```

Az `install.sh` egy OS-detect wrapper: nyelvet kérdez (Magyar/English, `MARVEEN_LANG`), majd az észlelt rendszer szerint tovább-indítja a valódi telepítőt (`install-macos.sh` Darwinon, `install-linux.sh` Linuxon). A telepítő végigvezet: függőségek, Claude Code bejelentkezés, Telegram bot, a bot/márka neve, szolgáltatások indítása. Frissítés a forkból: `./update.sh` (ff-only pull az `origin`-ról).

Ha az OS-detektálást ki akarod kerülni, az OS-specifikus szkript közvetlenül is hívható (`./install-linux.sh` / `./install-macos.sh`) — funkcionálisan ugyanoda vezet, csak a nyelv-prompt és a wrapper-kényelem marad ki. **macOS-en NE hívd az `install-linux.sh`-t közvetlenül**: a két szkript ténylegesen eltérő (launchd vs. systemd guard-timerek), az `install.sh` ezért route-olja külön.

A telepítő a Claude Code bejelentkezést a SAJÁT CLI-folyamatában intézi, nem a dashboard webes onboarding-varázslóján keresztül. A dashboard onboarding varázsló "Claude token" lépése (`POST /api/onboarding/claude-auth`) csak dashboard-bejelentkezés (owner session) után használható -- egy friss installon, mielőtt bármelyik dashboard-felhasználó létezne, 403-at ad `first_run_cli_required` kóddal, és a hibaüzenet megmondja a parancsot: `npm run dashboard-user -- add <felhasznalonev>`. Ez szándékos, nem hiba (kártya `a9417631`, lásd DECISIONS.md): a megosztott flotta-token sosem minthet önmagának bejelentkezést (kártya `49960046`).

Alapértelmezés szerint a dashboard a 3420-as porton indul (`http://localhost:3420`). Egyedi port beállításához:

```bash
./install-linux.sh --port 3421   # vagy: WEB_PORT=3421 ./install-linux.sh (install-macos.sh ugyanígy)
```

### Windows (WSL) — a fork elsődleges környezete

```powershell
git clone https://github.com/R4CK/mikrob.git
cd mikrob
.\install-windows.ps1
```

A telepítő beállítja a WSL-t (Ubuntu) és azon belül telepíti a rendszert. Ha a PowerShell wrapper elakad, nyisd meg az Ubuntu-t és a WSL shellben futtasd közvetlenül a Linux-telepítőt:

```bash
git clone https://github.com/R4CK/mikrob.git && cd mikrob && ./install-linux.sh
```

### Docker (English)

Marveen also runs as a container with Docker Compose, on any Linux server with Docker:

```bash
git clone https://github.com/R4CK/mikrob.git && cd mikrob
docker compose up -d
docker compose logs marveen   # the dashboard link
```

The dashboard listens on the server's `127.0.0.1` only: connect with Marveen Bridge or an SSH tunnel, or use your own domain with automatic HTTPS (`MARVEEN_DOMAIN=... docker compose --profile tls up -d`). The setup wizard in the dashboard asks for the owner, the Claude login (`claude setup-token`) and the chat channel. Full guide: [docs/docker.md](docs/docker.md).

A telepítő (vagy a Docker-es setup wizard) végigvezet a beállításokon:
1. Függőségek ellenőrzése és telepítése
2. Claude Code bejelentkezés
3. Telegram bot létrehozása
4. Személyes beállítások (a bot neve és a termék/márka neve)
5. Szolgáltatások indítása

### Branding (env)

Két független beállítás (`.env`):

| Kulcs | Mi ez | Default |
|-------|-------|---------|
| `BOT_NAME` | a fő ügynök megjelenített neve | `Marveen` |
| `BRAND_NAME` | a termék neve a dashboard fejlécében | `BOT_NAME` |

A `MAIN_AGENT_ID` (a `BOT_NAME` ASCII slug-ja) és `SERVICE_ID` (a `BRAND_NAME` slug-ja) automatikusan származik. Ha `BRAND_NAME == BOT_NAME`, a systemd/launchd unit-nevek byte-azonosak a márkázatlan telepítéssel — a helyben történő frissítés nem törik el.

## Használat

### Dashboard

http://localhost:3420 — memória, kanban, ügynökök, ütemezés, Vault, terminál.

### Csatorna (Telegram, Slack vagy Discord)

Ez a fork öt csatorna-providert támogat: **Telegram** (alapértelmezett), **Slack**, **Discord**, **Google Chat**, **Microsoft Teams**. A telepítő Telegram/Slack/Discord közül kér választást; a `CHANNEL_PROVIDER` env-kulcs manuálisan is átállítható a többire. Csatornaváltáshoz futtasd újra a `./install-linux.sh`-t, vagy szerkeszd a `.env`-et és indítsd újra a szolgáltatást (`./scripts/stop.sh && ./scripts/start.sh`).

#### Discord (alternatív)

```env
CHANNEL_PROVIDER=discord
```

Discord bot létrehozása: discord.com/developers/applications. A futtatóhoz `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID` és `OPERATOR_DISCORD_USER_ID` szükséges; részletek: [docs/channels.md](docs/channels.md).

→ **Részletek + provider-specifikus lépések:** [docs/channels.md](docs/channels.md)

### Ágensek

A Csapat oldalon hozhatsz létre újat. Mindegyik ügynök saját:
- csatorna-botot (Telegram/Slack/Discord/stb.)
- személyiséget (`SOUL.md`)
- utasításokat (`CLAUDE.md`)
- memóriát és skilleket kap

### Bot profilkép

A telepítő pixel-art avatart generál és elküldi a beállítási utasításokkal. Egyedi kép beállításához:

1. Tedd a fájlt `agents/<ÜGYNÖK_NEVE>/avatar.png` alá (png/jpg/jpeg/webp)
2. Indítsd újra a szolgáltatást (`./scripts/stop.sh && ./scripts/start.sh`)

A dashboardon (Csapat oldal) is cserélhető: kattints a bot kártyájára, válassz a galériából vagy tölts fel sajátot.

### Ütemezések

task (mindig szól) vagy heartbeat (csak fontosnál) — lista, napi idővonal, heti nézet.

### Vault

A titkokat/SSH-kulcsokat a Vault-oldalon kezeled (AES-256-GCM); a `.mcp.json`-ben csak `vault:SECRET_ID` referenciák állnak, a Scan & Import megtalálja a meglévő plaintext kulcsokat.

→ **Részletek:** [docs/vault.md](docs/vault.md)

### Ágens monitorozás

A `scripts/monitor_agents.sh` egyetlen tmux `monitor` session-be fogja össze az összes futó ügynök session-jét (iTerm2 Control Mode-dal, `-CC`, minden ügynök külön tabként). Automatikusan felderíti a futó `agent-*` és `<szolgáltatás>-channels` session-öket; a monitor session törlése az ügynök-session-öket nem érinti, csak a linked-window referenciákat szünteti meg.

```bash
./scripts/monitor_agents.sh
```

### Frissítés és visszaállás

```bash
./update.sh                      # ff-only pull + rebuild + service-restart, rollback-pont mentése
./recovery-prev-version.sh --list        # elérhető rollback-pontok
./recovery-prev-version.sh --dry-run     # mit tenne (nincs változás)
./store/rollback-guard.sh --check <sha>  # elfogadható-e ez a rollback-cél?
./store/fix-landed-check.sh --commit <sha>  # tényleg földet ért-e ez a fix?
./store/fix-landed-check.sh --sweep         # mely "kész" kártyák kódja nincs élesben?
```

#### Visszaállítási runbook (`./recovery-prev-version.sh`)

A valós rollback újraindítja a szolgáltatást -- éles visszaállást a tulajdonos futtat manuálisan, soha automata hívó. Minden lépés alább a tényleges script `--help`/`--list`/`--dry-run` kimenetével van ellenőrizve, élő rollback futtatása nélkül.

**1. Rollback-pontok listázása.** A `store/.update-history` minden checkpointot, update-et és visszaállítást sorban tart (ISO-időbélyeg, esemény, ág, FROM-sha, TO-sha, megjegyzés):

```bash
./recovery-prev-version.sh --list
```

```
Jelenlegi verzió: 840c9761 (develop)
Rögzített pontok (store/.update-history):
  2026-12-10T15:11:34+0100  checkpoint develop  840c9761 -> 840c9761  pre-update auto
  2026-12-10T15:48:16+0100  rollback-refused ... c29e70a1  a cel 382 committal van hatra (max 50) -- ez elavult rollback-cel
  2026-12-10T15:48:22+0100  rollback   develop  840c9761 -> c29e70a1  recovery
```

Ha a napló üres, a script a legutóbbi 12 commitot listázza `git log --oneline`-nal, hogy abból válassz `--to <sha>`-val.

**2. Egy konkrét verzió kiválasztása és dry-run.** A listából kimásolt (akár rövid) sha-val, változás nélkül:

```bash
./recovery-prev-version.sh --to <sha> --dry-run
```

Kimenet (mért, elfogadható célra): a rollback-guard verdiktje, a forrás- és célverzió, a store/ érintetlenségének jelzése, és a tényleges lépéslista, ami éles futáskor lezajlana (`git checkout` -> szükség esetén `npm ci` + `better-sqlite3` rebuild -> `npm run build` -> `dist/.built-commit` -> service-restart) -- de **semmi nem történik**, ez csak a terv.

**3. Visszaállítás a kiválasztott verzióra.** Alapból megerősítést kér, mert a checkout + restart leállítja és újraindítja a futó szolgáltatást (a mikrob-channels session is újraindul vele):

```bash
./recovery-prev-version.sh --to <sha>
# Biztosan visszaállítod és újraindítod a szolgáltatást? [y/N]
```

Automatizált/script hívásnál a kérdés kihagyható:

```bash
./recovery-prev-version.sh --to <sha> --yes
```

**4. Mikor tagadja meg a distance-guard, és a tudatos felülbírálás.** A `store/rollback-guard.sh` három feltételt ellenőriz: a cél őse-e a jelenlegi HEAD-nek, legfeljebb 50 committal van-e hátra, és tartalmazza-e a padló-commitot (`5bc0983`). Egy 143 committal régebbi célra (mért, `--dry-run`):

```bash
./recovery-prev-version.sh --to <sha> --dry-run
```
```
[rollback-guard] Ezt a célt éles futáskor MEGTAGADNÁ: a cel 143 committal van hatra (max 50) -- ez elavult rollback-cel, nem egy frissites visszavonasa
```

Éles (nem dry-run) futásnál ugyanez exit 3-mal megáll, és a döntés bekerül a `store/.update-history`-ba (`rollback-refused`) + a `store/rollback-guard.log`-ba, a tulajdonos pedig értesítést kap. A tudatos, mélyebb visszaállás emberi kézzel továbbra is lehetséges:

```bash
./recovery-prev-version.sh --to <sha> --force
```

**Fontos:** a `--force` csak az interaktív operátor kezében létezik. Az `update.sh` és a `store/update-finalize.sh` minden automata rollback-ága kizárólag sima `rollback_guard_check`-et hív, `--force` nélkül -- ha a cél elavult vagy túl messze van, az automatizmus a jelenlegi verzión marad és megáll, nem erőszakolja át a visszaállást.

**5. Alapértelmezett cél: visszaállás a frissítés előtti verzióra.** `--to` nélkül a script a `store/.update-history` legutóbbi `update` sorának FROM-sha-ját veszi célnak -- pontosan azt a verziót, amin a legutóbbi `./update.sh` előtt álltál:

```bash
./recovery-prev-version.sh
# Biztosan visszaállítod és újraindítod a szolgáltatást? [y/N]
```

Ha a naplóban nincs `update` bejegyzés, a script hibát ad és a `--list` kimenetét mutatja, hogy kézzel válassz `--to <sha>`-t.

**6. Checkpoint kockázatos munka előtt.** Nem-destruktív: csak egy sort ír a `store/.update-history`-ba, a HEAD-et nem mozdítja:

```bash
./recovery-prev-version.sh checkpoint "pre-risky-migration"
```

Ugyanezt hívja az `update.sh` is minden frissítés előtt (`pre-update auto` megjegyzéssel), így egy sikertelen frissítés előtti állapot mindig megtalálható a listában `--to` nélkül is.

**7. Előre lépés újra, rollback után.** A rollback detached HEAD-en hagy a célcommiton; a branch-re visszatéréshez és a legfrissebb verzió felvételéhez:

```bash
git checkout develop && ./update.sh
```

**8. Mi éli túl a visszaállást, és mi nem.** A `store/` (SQLite DB, tokenek, memória, kanban, `.update-history` maga) `.gitignore`-ban van, ezért egy `git checkout` SOHA nem érinti -- a memóriák, kártyák és hitelesítő adatok a rollback előtt és után ugyanazok. Amit a checkout IGEN visszavisz: a tracked kód (`src/`, `web/`, scriptek), a `package.json`/`package-lock.json` (ha változott, a script `npm ci` + `better-sqlite3` rebuild-et futtat), és a `dist/` újrafordítása. Egy élő `operator`-hatókörű eszközkulcs külön figyelmeztetést kap, ha a célverzió kódja még nem ismeri a scope-fogalmat (ott minden kulcs `full`-ként viselkedne) -- ezt a visszaállás ELŐTT kell kezelni (`DELETE /api/auth/device-keys/<id>` vagy a dashboard).

**9. Ellenőrzés visszaállítás után.** A script maga is leellenőrzi, hogy a HEAD tényleg a célon áll-e újraindítás után, és csak akkor írja ki a „✓ Visszaállítva" sort -- ha valami más mozdította közben a HEAD-et, `FIGYELEM` üzenettel exit 1-et ad, NEM jelent hamis sikert. Kézi utóellenőrzés:

```bash
curl -fsS -m 3 -o /dev/null http://127.0.0.1:3420/ && echo "dashboard válaszol"
cat dist/.built-commit                          # melyik commitból épült a futó build
./store/fix-landed-check.sh --commit <sha>      # ez a konkrét commit tényleg itt van-e, lefordítva
```

A `fix-landed-check.sh` négy kérdést válaszol meg egy commitra: benne van-e az integrációs ágban, benne van-e az élő install HEAD-fájában, az érintett fájlok a lemezen is megvannak-e, és a `dist/.built-commit` szerint a build tartalmazza-e. Gép-olvasható első sor (`LANDED` / `NOT-LANDED <okok>` / `UNKNOWN <mit nem lehetett ellenőrizni>` / `ERROR:<ok>`), exit 0/1/3/2 -- `UNKNOWN` azért külön állapot, mert egy le nem futott ellenőrzés nem lehet néma zöld.

**10. Hibakeresés.**
- **A dashboard nem jön vissza újraindítás után:** nézd meg a `store/recovery.log`-ot (a teljes `npm`/build kimenet is odaíródik) és futtasd kézzel `curl -fsS -m 3 http://127.0.0.1:3420/`-t. Ha a build a célcommiton elbukott, a script ezt jelzi és a régi, memóriában futó folyamatot érintetlenül hagyja -- válassz másik célt a `--list`-ből.
- **A rollback-guard megtagadta a célt:** nézd meg a pontos okot (`a cel NEM ose`, `tul tavoli`, `padlo alatt`) a kimeneten vagy a `store/rollback-guard.log`-ban; vagy válassz közelebbi célt a `--list`-ből, vagy ha tudatosan mélyebbre mész, `--to <sha> --force`.
- **A fa dirty (lokális módosítás van):** a script a checkout előtt automatikusan `git stash push`-ol, és sikeres build után visszateszi (`git stash pop`); build-hiba esetén is visszateszi, mielőtt kilép. Konfliktusos `stash pop` esetén a módosítás a `git stash list`-ben marad, kézi feloldás kell.
- **`npm ci` sikertelen a célcommiton:** a script folytatja (a régi `node_modules` marad), de figyelmeztet -- futtasd kézzel `npm ci`-t a cél commithoz, majd `npm run build`-et.

A `fix-landed-check.sh --sweep` a kanban REVIEW-kommentjeiből szedi ki a commitokat, és megmondja, mely
késznek jelentett kártya kódja nincs valójában élesben; érvénytelen `--limit`/`--status` vagy nulla
lefedettség esetén `ERROR:nothing-checked`-et ad (exit 2), nem jelent hamis "minden landolt"-ot. Mindkét
script szigorúan **csak olvas**: git plumbing, read-only SQLite, `stat` -- nem mergel, nem checkoutol,
nem indít újra semmit.

A `ROLLBACK_GUARD_MAX_DISTANCE` és `ROLLBACK_GUARD_MIN_SHA` env-változóval felülírható (teszt/fork
célra); érvénytelen (nem numerikus) `ROLLBACK_GUARD_MAX_DISTANCE` az 50-es alapértékre esik vissza, nem
kapcsolja ki az ellenőrzést, és minden nem-alapértelmezett konfig nyomot hagy a
`store/rollback-guard.log`-ban -- egy gyengített biztonsági kontroll nem lehet néma.

**Miért van ez a guard.** 2026-08-06-án egy elavult rollback-cél 529 committal vitte vissza az élő
installt, egymás után háromszor, mindannyiszor „sikeres" naplóbejegyzéssel -- a visszaállított fa
ugyanis újra magával hozta a régi `store/update-health-watchdog.sh`-t, ami ugyanazt az elavult célt
olvasta. A `scripts/start.sh` ezért induláskor karanténba is teszi ezt a scriptet, ha bárhogy
visszakerülne (`store/quarantine/`).

### Ügynökönkénti költségkeret

A CostOps-konfigurációban (`costops-config.json`) ügynökönként havi keret adható (`budgets`, `scope: "agent"`), az árakat a `token_prices` adja; ár nélküli modellt a rendszer nem becsül, árazatlannak jelöl. A `warning` és a `hard` szint havonta egyszer riaszt. A `hard` szint is csak riaszt: nem állítja le és nem lassítja az ügynököt. Ha egy hónapban árazatlan tokenek is vannak, arról külön, havonta egy riasztás megy, mert azok nincsenek benne a keret százalékában.

### Remote access key enrollment

A helper that lets an operator enroll a single device's SSH public key with a tightly restricted `authorized_keys` entry, then hands back a copyable connection bundle. Each device carries its own revocation id (`marveen-remote:<uuid>`) so access can be replaced or removed per device.

Run it with the public key line as a single quoted argument:

```bash
npm run remote-enroll -- "ssh-ed25519 <base64 key> marveen-remote:<uuid>"
# optional flags:
npm run remote-enroll -- --host 203.0.113.10 --port 2222 "ssh-ed25519 <base64 key> marveen-remote:<uuid>"
```

The public key line must be exactly three fields (type, key, comment) with no `authorized_keys` options and no extra fields. Only `ssh-ed25519` keys are accepted, and the comment must be `marveen-remote:<uuid>` (uuid v4).

It appends (or replaces, when the same id is re-enrolled) this restricted line to the invoking user's `~/.ssh/authorized_keys`:

```
restrict,port-forwarding,permitopen="127.0.0.1:3420",command="/bin/false" ssh-ed25519 <base64 key> marveen-remote:<uuid>
```

`restrict` disables pty, agent, and X11 forwarding; the forced command is `/bin/false`; and the only endpoint the key may open is `127.0.0.1:3420`. The write is atomic (temp file plus rename) and guarded by an `authorized_keys.lock` file so concurrent runs cannot corrupt the list. `~/.ssh` is created 0700 and `authorized_keys` 0600 when missing; if either already exists with looser permissions the tool warns instead of changing them silently.

After enrolling, it prints a base64 connection bundle between clearly marked delimiters. The bundle carries the host, SSH port and user, the fixed remote port (3420), the device id, the machine's `ssh-ed25519` host key, and -- by default -- the dashboard bearer token (`DASHBOARD_TOKEN` env or `store/.dashboard-token`), so the connecting app can authenticate against the dashboard without a separate step. A token-bearing bundle is a SECRET: hand it over on a private channel only, never by email or shared chat. Pass `--no-dashboard-token` to emit a token-free bundle (the device user must then obtain the dashboard access URL out of band). If no token can be found the tool warns and emits a token-free bundle. The host key is looked up in the known public-key locations (`/etc/ssh`, `/private/etc/ssh`, Homebrew and `/usr/local` prefixes) and, when none of those files exist -- as on stock macOS -- read from the running SSH server itself via `ssh-keyscan` on loopback. The connecting side requires the host key, so if it cannot be obtained from any source the tool exits with an error instead of printing an unusable bundle; start the SSH server (macOS: System Settings > General > Sharing > Remote Login) and re-run. When `--host` is not given, the tool prints a hint to verify the resolved address is the one the device will reach.

To revoke a device, delete the line whose comment matches its id (`marveen-remote:<uuid>`) from `~/.ssh/authorized_keys`.

### Leállítás / indítás

```bash
./scripts/stop.sh
./scripts/start.sh
```

### VPS / AWS EC2 telepítés (szerver)

Linux VPS-en (Ubuntu 22+, Debian 12+) az `./install.sh` automatikusan az `install-linux.sh`-t futtatja. Headless szerveren a bejelentkezéshez OAuth token kell, mert nincs böngésző.

```bash
# 1. A SAJÁT gépeden (ahol van böngésző):
claude setup-token
# Másold ki a generált tokent (sk-ant-oat01-...)

# 2. A VPS-en (ebből a forkból telepíts):
export CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...
cd ~
git clone https://github.com/R4CK/mikrob.git
cd mikrob
./install.sh    # automatikusan install-linux.sh-t futtat
```

A token 1 évig érvényes. Ne állíts be `ANTHROPIC_API_KEY`-t mellé.

**Fontos VPS-specifikus tudnivalók:**
- **RAM**: legalább 2 GB ajánlott (t3.small). 1 GB-os gépen az npm build swap nélkül elbukhat -- a telepítő figyelmeztet és felajánl swap-létrehozást.
- **claude.ai MCP-k**: ha a claude.ai fiókodban sok MCP connector van engedélyezve, a headless claude session megpróbálja betölteni mindet, ami instabilitást okozhat. Telepítés előtt tiltsd le a felesleges MCP-ket a claude.ai Settings oldalán.
- **Közvetlen futtatás**: `./install-linux.sh` (Linux) vagy `./install-macos.sh` (macOS) ha az OS-detekciót ki akarod hagyni.

## Követelmények

- Windows 10/11 (WSL), Linux vagy macOS
- Node.js 20+
- Claude Code CLI (Claude Max/Pro előfizetés)
- Telegram fiók

## Dokumentáció

Részletes, funkciónkénti leírások a [`docs/`](docs/README.md) mappában.

| Terület | Lap |
|---------|-----|
| Ügynök-flotta + inter-agent | [docs/agent-fleet.md](docs/agent-fleet.md) |
| Memória-rendszer (FTS5 + vektor + RRF) | [docs/memory-system.md](docs/memory-system.md) |
| Kanban (auto-breakdown, swimlane, WIP, Gantt) | [docs/kanban.md](docs/kanban.md) |
| Heartbeat + fokozatos autonómia | [docs/heartbeat-autonomy.md](docs/heartbeat-autonomy.md) |
| Vault & titkosítás | [docs/vault.md](docs/vault.md) |
| Biztonság-keményítés | [docs/security-hardening.md](docs/security-hardening.md) |
| Ütemezett feladatok | [docs/scheduled-tasks.md](docs/scheduled-tasks.md) |
| Háttér-feladatok | [docs/background-tasks.md](docs/background-tasks.md) |
| Skill-factory (öntanulás) | [docs/skill-factory.md](docs/skill-factory.md) |
| Channels (Telegram / Slack) | [docs/channels.md](docs/channels.md) |
| Költöztetés másik gépre | [docs/MIGRATION.md](docs/MIGRATION.md) |
| Konfiguráció-referencia | [docs/config-reference.md](docs/config-reference.md) |

## Alap és köszönet

Ez a rendszer a **[Marveen](https://github.com/Szotasz/marveen)** (Szota Szabolcs, "AI a mindennapokban") keretrendszerre épül, és több külső projektre. A teljes forrás/szerző/licensz-felsorolás az [ATTRIBUTIONS.md](./ATTRIBUTIONS.md) fájlban. Köszönet a Perplexity AI-nek (Bumblebee), Artem Zhutovnak (handoff / retrospective / skill-management skill-suite), Mike Van Hornnak (printing-press), Andrej Karpathynak (CLAUDE.md-minta és a kódminőségi alapelvek) és Matt Pococknak (handoff-design tippek) a munkájukért.

**Az alap-projekt készítője:** Szota Szabolcs — AI-konzultáns, az "AI a mindennapokban" csatorna alapítója. Az alap-Marveen közössége és támogató-anyagai:

- **Skool közösség**: [skool.com/ai-a-mindennapokban](https://skool.com/ai-a-mindennapokban)
- **YouTube**: [AI a mindennapokban](https://www.youtube.com/@aiamindennapokban)
- **Weboldal**: [aiamindennapokban.hu](https://aiamindennapokban.hu)

Ez a fork (`R4CK/mikrob`) saját, elkülönült telepítés — a fenti csatornák az alap-keretrendszer forrásaihoz vezetnek, nem ehhez a forkhoz.
