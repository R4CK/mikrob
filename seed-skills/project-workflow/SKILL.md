---
name: project-workflow
description: The mandatory team workflow for any non-trivial project — Phase/Task/Subtask decomposition, Kanban ownership + progress %, 10-minute stuck detection, and author-cannot-verify sign-off. Use whenever the user assigns a multi-step project or feature to the fleet. Encodes the standing rules and the full agent team roster.
version: "1.0.0"
related_skills: [frontend-design-research, plan-grilling, user-flow-menu-design]
---
# Project Workflow (csapat-szabályok)

## Mikor használd
Bármilyen nem-triviális feladatnál/projektnél, amit a felhasználó ad. Ezek KÖTELEZŐ szabályok, nem opcionálisak.

## A 4 szabály
1. **Felbontás Fázis -> Feladat -> alfeladat -> al-alfeladat (4+ szint).** Minden munkát LEGALÁBB négy szinten bontasz le, és az alfeladatokat tovább bontod konkrét lépésekre, ahányszor szükséges. A Kanbanon ez rekurzív parent/child kártyákkal valósul meg (`parent_id`): Fázis = top, Feladat = gyerek, alfeladat = unoka, al-alfeladat/lépés = dédunoka (mélyebben is, ha a feladat indokolja). Nagy/kockázatos alfeladatnál (pl. hash-lánc, offline-sync, provisioning, auth) a 4. szint kötelező.
1b. **Terv-fázisú grilling KÖTELEZŐ kockázatos/nehezen-visszafordítható Fázis/Feladat-kártyánál, MIELŐTT `in_progress`-be kerül vagy dispatch elmegy (kártya 1161c9ed, a gstack-értékelés (C) mintája, kártya 6249d0a6).** A `plan-grilling` skill (közösségi átvétel, mattpocock/skills, MIT) MÁR LÉTEZIK, de eddig senki nem hívta -- 0 hivatkozás volt ebben a skillben és a CLAUDE.md-ben, tehát a képesség megvolt, csak nem volt bedrótozva a kötelező folyamatba. A helyes lépés a MEGLÉVŐ bekötése, nem új review-lánc építése (gstacknek 4 külön szekvenciális review-parancsa van erre; nekünk egy skill elég, ami mind a 8 tengelyt egy menetben lefedi). Mielőtt egy 1. szabály szerint felbontott Fázis- vagy Feladat-kártyát `in_progress`-be teszel: fuss le a `plan-grilling` skillel a terven, PONTOSAN azoknál a kártyáknál, ahol a skill saját kritériuma szerint indokolt (kockázatos, nehezen visszafordítható, architektúra/design döntés, vagy "sounds fine, de nincs stressz-tesztelve") -- a skill saját Pitfalls-szakasza szerint TRIVIÁLIS/jól ismert/könnyen visszafordítható munkánál kihagyandó, a grillingnek ára van. A verdiktet (GO / GO-WITH-CHANGES / RETHINK + a load-bearing feltételezés + a legvalószínűbb bukási pont) röviden írd a kártya leírásába vagy egy kommentbe, MIELŐTT a munka elindul.
1c. **Divergens fázis a grilling ELŐTT, és ez MikroB dolga, nem a mérnöki ügynököké (kártya `1d4cdcaa`).** Az 1b. pont grillingje KONVERGENS: egy MEGLÉVŐ tervet támad, és a legjobb kimenete "ez a terv tartja magát". Azt sosem kérdezi meg, hogy jó tervet grillezünk-e -- alternatívát nem generál. Ahol ez számít (új feature iránya, architektúra-választás, "mit építsünk egyáltalán"), ott a grilling elé jön egy divergens lépés: `idea-refine` (5-8 variáció inverzió/kényszer-elvétel/egyszerűsítés lencsékkel, majd 2-3 irányba klaszterezés), és ha maga a KÉRÉS alulspecifikált, `interview-me` (egy-kérdés-egyszerre, amíg a valódi szándék meg nem van).

   **Mindkettő KIZÁRÓLAG MikroB-é, és ez mérés, nem ízlés:** az `idea-refine` az `AskUserQuestion` toolra épül, az `interview-me` 17 helyen mondja ki, hogy emberrel folytatott beszélgetés. Egy flotta-mérnök ügynöknek NINCS kivel lefolytatnia -- ha megpróbálná, a saját találgatásait írná le a felhasználó válaszaként, ami rosszabb, mint a kihagyás. Mérnöki ügynök tehát ne hívja; ha egy kártya alulspecifikáltnak tűnik, a helyes lépés változatlanul egy rövid kérdés MikroB felé.

2. **Felelős + százalék + színes ügynök-label a kártyán, láthatóan.**
   - Felelős: a kártya `assignee` mezője (látszik a UI-ban).
   - Százalék: a kártya CÍMÉBE tett `[NN%]` marker (pl. `Login form [40%]`), mert nincs natív progress mező. Frissítsd PUT-tal ahogy halad.
   - **Színes label:** minden kártyára tedd rá a felelős ügynök `@<agent>` SZÍNES labeljét, hogy a táblán színnel is látszódjon kié a feladat. A labelt egyszer hozd létre ügynökönként (`POST /api/kanban/labels` {name:"@backend", color:"#3b82f6"}); a paletta 6 szín: `#3b82f6 #0ea5e9 #10b981 #14b8a6 #8b5cf6 #64748b`. **Kártyához CSATOLNI a MEGLÉVŐ label ID-jével:** `POST /api/kanban/<cardId>/labels` body `{"labelId":"<label-id>"}` -- NEM `{name,...}` és NEM `{label,color}` (azok 404 / "Címke nem található"). A meglévő labelek + ID-k: `GET /api/kanban/<cardId>/labels`. Az @<agent> labelek többnyire már léteznek, csak csatolni kell.
2c. **Self-advance kártyafelvétel `store/self-advance-pickup.sh <ügynök> <cardId>`-n át megy, nem kézi PUT-on (kártya 3906d77b).** Amikor mérnöki ügynök a saját sorában veszi fel a következő `planned` kártyát (root CLAUDE.md 11a szabály), NE `curl`-ozz közvetlenül egy `POST /api/kanban/<id>/move {"status":"in_progress"}`-öt -- hívd ezt a scriptet helyette. Egy menetben elvégzi: Ollama-egészség-ellenőrzés (sose blokkol, hiányzó/lefagyott modell esetén csendben ONLINE-ra esik), `card-build-route.sh` a kártyára (`self-advance` attribúcióval a mérésben), LOCAL verdiktnél `offload-dispatch.sh` helyi draftot kér és felteszi a "LOCAL-LLM DRAFT" kommentet, majd MINDEN ágon (draft sikeres/sikertelen/kihagyott) a tényleges `in_progress` állapotváltást -- a draft-kísérlet sosem gátolja a felvételt. A draft csak draft: a típusellenőrzést/lintet/tesztet és a végső helyességet az ügynök felel, a QA+WhiteHat gate változatlan. Kikapcsolás egy körre: `LOCAL_FIRST_DRAFT=off` env vagy `store/local-first-draft.json {"enabled":false}`.
3. **10 perces beragadás-detektálás.** Ha egy in_progress kártya százaléka/`updated_at`-je 10 percig nem mozdul, valószínűleg beragadt. Beavatkozol: megnézed mi a blokk, újraindítod (re-dispatch az assignee-nek, vagy átveszed/átruházod). A `stuck-card-monitor` ütemezett feladat ezt 5 percenként ellenőrzi és jelez.
3b. **A DISPATCH-UZENET ELAVULHAT -- a statusz ujraolvasasa az ELSO lepes (kartya ffaa4ff1).** Egy dispatch a tabla akkori allapotara keszul, a cimzett viszont percekkel-orakkal kesobb olvassa el, kulonosen ha epp mas munkan van. Mire odaer, a kartya lehet kesz, mas kezeben, vagy ujranyitva egy mas leletttel. Harom ugynok futott ebbe egy nap alatt; a koltseg vagy egy mar elkeszult dolog ujraepitese, vagy egy kor verifikacio.
   - **Kuldoi oldal (automatikus, nem kell rá emlekezni):** a `POST /api/messages` a kuldes pillanataban hozzafuzi minden hivatkozott kartya `status`-at es `updated_at`-jat (`[card-state @send]` blokk). Ez SZERVER-oldalon tortenik, tehat egy elfelejtett kezi bekezdés nem hianyzik belole.
   - **Fogadoi oldal (ez a KOTELEZO szabaly):** barmely dispatch/nudge/re-dispatch feldolgozasanak ELSO lepese a kartya FRISS allapotanak lekerdezese (`GET /api/kanban` + szures id-re), MIELOTT barmilyen munka -- olvasas, epites, agent-inditas -- elkezdodne. Ha a stamp es a friss allapot elter, a friss nyer, es a dispatch elavult: ne epitsd ujra, hanem jelezd vissza.
   - A stamp HINT, nem engedely es nem zar. Nem helyettesiti az ujraolvasast: azert van, hogy az elavulas SZEMBETUNJON, ne azert, hogy megsporolja az ellenorzest.
3c. **`FINDING:` komment egy hosszú/több-ülésű kártyán -- a terv túléli a kompaktálást (OthmanAdi/planning-with-files mintája, ADAPT 6/10).** A kártya címének `[NN%]`-je + leírása már a "task_plan.md" szerepét tölti be (rule 2), a komment-lista pedig a session-naplót (progress.md) -- ami hiányzott: egy "findings.md" jellegű, útközbeni jegyzet. Ha egy kártya több dispatch-echo-n/kompaktáláson át húzódik (a te saját sessioned is összefoglalódhat, mielőtt a kártya lezárul), a köztes felismeréseket (mért adat, kizárt hipotézis, gyökér-ok, döntés) ÍRD KI `FINDING: <egy-két mondat>` prefixű kommentbe AZONNAL, ne csak a végső REVIEW-ba gyűjtsd -- egy kompaktálás-utáni összefoglaló pontosan az ilyen köztes lépéseket veszítheti el, a kártya commentjei viszont nem. Egy frissen ébredt/másik ügynök a `GET /api/kanban/<id>/comments`-tel újraépítheti a trajektóriát a `FINDING:` prefixek mentén, ugyanúgy ahogy a `REVIEW:`/`SKIP:` prefix már ma is elsőosztályú marker (4. szabály). Nem kötelező minden kártyán -- csak ott, ahol a munka ténylegesen több lépésben/ülésben zajlik.
4. **Készterméket csak NEM a készítő ellenőrizhet — KOCKÁZAT-ALAPÚ gate-tiering (csapat-szabály 2026-07-05).** Minden kész kártyát MINIMUM 2 független ügynök ellenőriz; a készítő SOHA nem ellenőrzi a sajátját. A gate-pool 3 tagú: **QA** (funkcionális), **WhiteHat** (per-finding, STRIDE/OWASP), **RedHat** (adverzariális kill-chain). MikroB TTE-feladata (állandó orchestrátor-kötelesség) kártyánként kiválasztani/váltogatni a gate-tagokat a kártya kockázata szerint:
   - **QA: MINDIG** (minden kártyán, ez az egyik a 2-ből). Nem alkudható.
   - **WhiteHat:** ha a kártya trust-boundaryt érint — auth, publikus/unauth endpoint, RBAC, multi-tenant scope, pénz, PII, file-upload, superadmin, crypto. Tiszta belső domain-logikánál (nincs új támadási felület) helyette a másik gate-taggal rotál.
   - **RedHat:** magas-tétű kártyákra + release/mérföldkő előtt — publikus write path, auth/session, superadmin, internet-facing. Ekkor **mind a 3** fut.
   - **Alap eset (2 gate):** QA + a kockázatnak leginkább megfelelő biztonsági gate (WhiteHat vagy RedHat), rotálva. **Magas-kockázat (3 gate):** QA + WhiteHat + RedHat.
   A befejező ügynök ELŐSZÖR írja meg a "REVIEW" kommentet, CSAK UTÁNA teszi a kártyát `waiting`-re (kártya e98a34d3: fordított sorrendnél egy közbeeső SIGSTOP-fagyasztás örökre REVIEW-komment nélküli, veszteglő `waiting` kártyát hagyhat hátra). **Ezt a két lépést `store/post-review.sh <cardId> <fájl> <actor> [reason]`-nal tedd meg, ne kézi curl-lal (kártya 88b67fb4):** posztolja a kommentet, visszaolvassa azonosító szerint, és csak egyezés esetén mozgatja `waiting`-re -- a backend2-incidens (egy kézi curl, amin a `-H @-` és a `--data-binary @-` is a stdin-t olvasta, a komment üres testtel ment ki, a kártya mégis `waiting`-be került) ezzel strukturálisan nem ismétlődhet meg. DONE csak akkor, ha MINDEN kijelölt gate PASS/GO. Bármelyik bukása -> vissza `in_progress` reprodukálható jelentéssel. MikroB orchestrálja és a PASS-ok után zárja. A puszta zöld teszt NEM bizonyíték (magic-link 151/151 zöld + 2 MAJOR).
   - **Checkpoint a `Gate-SHA:` mögött (F1.3, kártya 14bfc893).** Ha az építő ügynöknek saját git-worktree-je van, a `store/post-review.sh` a REVIEW-komment posztolása után egy ellenőrizhető checkpoint-commitot is felvesz (`store/agent-checkpoint.sh` + a `card_checkpoints` tábla), best-effort és fail-open -- hiányzó worktree vagy checkpoint-hiba a REVIEW-t NEM akadályozza. A `gate-closure-check.py --card-id/--db` ág ezért meg tudja mondani, HOGYAN hiányzik a REVIEW `Gate-SHA:`-ja a checkpointok közül: ha a sha commit-objektumként LÉTEZIK valahol, csak nincs rá checkpoint-sor, a verdikt `CHECKPOINT_FAIL`; ha a sha SEHOL nem létezik commitként egyetlen elérhető klónban sem, a verdikt `FABRICATED` (kézzel beírt vagy kitalált sha) -- ez utóbbi csak akkor dönthető el, ha legalább egy klón fizikailag elérhető, különben a régi fail-open `CHECKPOINT_FAIL` marad érvényben.
   - **SKIP-marker konvenció (RedHat mintája, a felhasználó jóváhagyta 2026-08-13):** ha egy gate-ügynök (QA/WhiteHat/RedHat) egy `waiting`+REVIEW kártyát talál, ami a `Gate:` sor szerint NEM az ő hatáskörébe esik, írjon egy rövid `<AGENT> SKIP: nem az én hatáskorom` kommentet a kártyára (indoklással, pl. "nincs trust-boundary" vagy "nem a designalt gate"), UGYANÚGY ahogy a REVIEW-t is felismeri a self-advance-loop. Ez visszajelzi a self-advance mechanizmusnak, hogy a kártyát MÁR MEGNÉZTE, és nem próbálja újra minden ciklusban ugyanazt a nem-neki-szóló kártyát felvenni — enélkül a scan minden körben ugyanazon a kártyán akad el, és a nudger feleslegesen (token-égetve) ismétli a kört. Minden gate-ügynök (nem csak RedHat) kövesse ezt: a SKIP egy elsőosztályú, kereshető marker, ugyanolyan súlyú mint egy valódi verdikt a self-advance szempontjából, csak nem mozgatja a kártyát.
5. **Fázis/szülő automatikus lezárása.** Ha egy szülő-kártya (fázis, feladat, alfeladat) MINDEN gyereke `done` és nincs több tennivaló, a szülőt is `done`-ra teszed. Minden gyerek-lezárás után ellenőrizd felfelé rekurzívan: ha az volt az utolsó nyitott elem, zárd a szülőt is.
6. **Frontend-pairing (csapat-szabály 2026-07-05).** Minden USER-FACING feature/funkció (új feature, pl. versenytárs-elemzésből; VAGY user-facing viselkedést változtató bugfix) mellé MikroB AUTOMATIKUSAN létrehoz egy párosított **Fron Ted** frontend-kártyát (`@fron-ted`, a feature gyereke/testvére, backend kártyára hivatkozva). Két lépés: (1) user flow / IA a `user-flow-menu-design` skillel (hol él a navigációban, teljes journey, minden állapot); (2) frontend UI a `frontend-design-research` skillel, a backendhez drótozva + bekötve az app menü/navigációjába. A user flow-t Fron Ted maga generálja. QA a flow-teljességet + elérhetőséget is gate-eli. Tisztán belső/infra munkánál (adapter, migráció, type-fix -- nincs UI) NINCS pairing. Minden feature-dispatchnél és lezárásnál ellenőrizd: van-e a feature-nek Fron Ted frontend-kártyája; ha nincs, hozd létre.
6a. **A párosítás kimondott, lekérdezhető sor, nem próza (kártya d03b3eea mérése, 2026-08-16).** Mért adat: amikor a BE+FE pár EGYÜTT jön létre, a két oldal ténylegesen párhuzamosan épül (3/3 eset, 0,2-0,5 órás dispatch-átfedéssel) -- az időzítés tehát nem hibás. Ami hiányzik: 11/14 friss FE-kártyán a hivatkozás csak a leírás prózájában él, csak 10/29-nél van `parent_id` -- a szabály betartása NEM lekérdezhető, csak grep-elhető. A `Produces:`/`Consumes:` mintájára (lásd alább) a párosított kártyák leírásának elején kötelező: a backend kártyán `Pair-FE: <fron-ted kártya ID>`, a Fron Ted kártyán `Pair-BE: <backend kártya ID>`. MikroB tölti ki mindkettőt a kártyák LÉTREHOZÁSAKOR, egymásra mutatva -- nem utólag, nem az építő ügynökre bízva.

## Spec-sablon nem triviális kártyához (KÖTELEZŐ, Peti 10994/10998/11000, kártya 81452ce2, 2026-10-11)

Saját folyamat a zazencodes/zazencodes-season-3 `software-factory-claude-code` mintájára -- az ötletet
(kötelező spec elfogadási kritériummal, mielőtt épül) vettük át, a repónak NINCS licence (GitHub
`license:null`), ezért Peti döntése "csak saját": kódot, prompt-szöveget, sablon-szöveget a forrásból
NEM másolunk, csak olvasásra hivatkozunk rá (@555467c3, `src/software-factory-claude-code`).

**Melyik kártya "nem triviális" (plan-grilling verdikt, szándékosan SZŰK, hogy a kis kártyák ne lassuljanak):**
`[FÁZIS]`/`[FAZIS]`/`[FELADAT]` cím-tag, VAGY `priority` HIGH/URGENT, VAGY `[SEC]` cím-tag.

Egy ilyen kártya `in_progress`-be kerülés ELŐTT viselje a leírásában (vagy egy dedikált kommentben) ezt
az öt szakaszt:

- **Kontextus** -- valós fájl-/útvonal-hivatkozással (pl. `src/web/x.ts:42`, nem "a modul"), mi a
  jelenlegi állapot és miért kell a változás.
- **Követelmények** -- számozott lista, mit kell szállítani.
- **Ellenőrizhető elfogadási kritériumok** -- minden követelményhez EGY olyan parancs/oldal/fájl, amit
  a gate meg tud ismételni és egyértelmű igen/nem választ ad (pl. "`npx vitest run <fájl>` zöld", "a
  `/api/y` 200-at ad 404 helyett").
- **Nincs benne** -- amit a kártya SZÁNDÉKOSAN nem fed le.
- **Feltételezések** -- minden feltételezés saját sorban, a sor VÉGÉN kötelező mezővel:
  `(Termékdöntés: igen/nem)`. Ez a mező szándékosan EXPLICIT (nem egy a szövegen futó regex találja
  ki, hogy egy feltételezés termékdöntés-jellegű-e) -- a plan-grilling verdikt kifejezetten ezt kérte.

**Termékdöntés automatikus jelölése (F4-bekötés).** Ha a kártya leírásában, vagy a kártya felelősének
(assignee) vagy MikroB-nak egy kommentjében egy feltételezés sora `Termékdöntés: igen`-nel zárul (a
kitöltetlen `igen/nem` sablon-placeholder nem illeszkedik, és a mezőt más, harmadik fél kommentjéből a
gép nem fogadja el), a kártya automatikusan `[BLOKKOLT-Peti-dontes]` cím-taget kap és egy jóváhagyás-kérő
komment megy MikroB-nak. **A DÖNTÉSIG NEM SZABAD folytatni a kártyán megnevezett termékdöntés pontján --
de a rendszer ma ezt csak JELZI, nem ÁLLÍTJA MEG: a warn-only kapcsoló alatt a kártya `in_progress`-be
MEGY, a tag és a komment csak látható figyelmeztetés (WhiteHat2 NO-GO, komment 16326, F3/F4).** A
feloldás tartós: egy `Termékdöntés-jóváhagyva` komment MikroB-tól, ami a tagot a döntés-sor törlése
nélkül is véglegesen leállítja. A gép: `src/web/kanban-spec-template-guard.ts`.

**A kapcsoló MOST warn-only (plan-grilling GO-WITH-CHANGES, mérési időszak egy hétig).** A hiányzó
sablon ma csak egy figyelmeztető kommentet kap (`SPEC-TEMPLATE WARN`), a `planned -> in_progress`
átmenetet NEM blokkolja -- a `kanban-plan-grilling-guard.ts` mintájára épülő valódi kapuvá válás a mérés
után, külön döntés. Kikapcsolás: `SPEC_TEMPLATE_GUARD=off`.

A gate-ek (QA + WhiteHat2) a REVIEW-ban kritériumonként jelzik: teljesül / nem.

## Alfeladat-kártyák közötti szerződés (obra/superpowers `writing-plans` mintája, ADAPT 4/10)
Amikor egy Feladatot alfeladat-kártyákra bontasz, és a B alfeladat a A alfeladat kimenetére épül (függvény, típus, mezőnév), az A kártya leírásába/REVIEW-jébe kerüljön egy rövid **"Produces:"** sor a pontos szignatúrával (függvény/típusnév, paraméter- és visszatérési típus), a B kártya leírásába pedig egy **"Consumes:"** sor, ami erre hivatkozik. Enélkül a downstream kártya nem tudja, mire épít, és pont az a fajta csendes-drift alakulhat ki, ami a 33527dcd kártyán (spread-lauderolt kulcsok, deklarálva-de-nem-forwardolva) történt. Ez NEM külön dokumentum, csak egy-két sor a meglévő kártya-leírásban.

**No-Placeholders a kártya-leírásokban és REVIEW-kommentekben:** ugyanezen minta alapján kerüld a "TBD", "hasonló mint a X kártya", "később finomítjuk", "megfelelő hibakezelés" típusú, tartalom nélküli megfogalmazásokat -- vagy írd le a tényleges értéket/kódot, vagy hagyd nyitva explicit kérdésként.

## Eljárás (új projekt indításakor)
1. Hozz létre egy Fázis-szintű parent kártyát projektenként (assignee, `[0%]`).
2. Bontsd Feladatokra (child, `parent_id` = fázis), mindegyikhez assignee + `[0%]`.
3. Nagy Feladatot bonts alfeladatokra (unoka kártyák). A `/api/kanban/<id>/breakdown` LLM-breakdown segíthet.
4. Munka közben frissítsd a `[NN%]`-t és az állapotot. Kész -> ELŐSZÖR REVIEW komment, CSAK UTÁNA `waiting` (kártya e98a34d3, SIGSTOP-orphan elkerülése).
5. MikroB/QA ellenőriz -> `done`. Bukás -> vissza `in_progress` precíz bug-jelentéssel.

## Csapat-roster (subagent_type -> szerep)
**Mérnöki (dev team):**
- `fullstack-mvp-builder` — app/MVP nulláról
- `backend-architect` — skálázható backend/infra
- `frontend-component-engineer` — production UI komponensek
- `fron-ted` (**Fron Ted**) — frontend + awwwards/dribbble design-kutatás, mindig a legújabb megoldás
- `codebase-auditor` — kódbázis audit (read-only)
- `production-debugger` — éles bug / root cause
- `performance-optimizer` — sebesség/memória/skálázás
- `clean-architecture-refactorer` — kuszából tiszta architektúra

**Üzleti / minőség:**
- `qa-engineer` — teszt + független sign-off (DONE jog, nem saját munkára)
- `marketing-strategist` — pozicionálás, GTM, copy
- `legal-counsel` — jogász: ToS, Privacy, DPA, GDPR, IP;
  **clean-room spec review** (kártya 54763eb4): minden 2. üzemmódú (versenytárs-elemzés)
  spec KÖTELEZŐEN átmegy a jogászon, mielőtt fejlesztő ügynök hozzányúl.
  Kimenet: `LEGAL REVIEW: GO / GO feltétellel / NO-GO` a spec-kártyára.
  Checklist: `clean-room-legal-checklist` skill (elemzo saját mappájában).
- `finance-officer` — pénzügy: unit economics, burn, runway, árazás

**Koordináció:** MikroB (te) vagy a CEO/CTO szerep — felbontás, kiosztás, beragadás-kezelés, végső ellenőrzés.

## Buktatók
- Százalék nincs natív mezőként -> címbe tett `[NN%]`. Ne próbálj nem létező progress oszlopot írni.
- A 4. szabály megsértése (önellenőrzés) a leggyakoribb csúszás. Mindig más ellenőriz.
- **A gate saját ellenőrző parancsa NE kerüljön az építő dispatch-üzenetébe** (Q00/ouroboros ötlet, Peti jóváhagyása 2026-10-04, kártya e39b6fd7). Az elfogadási kritérium látható az építőnek, a gate konkrét próbája (parancs, mutáció, probe) nem -- különben az építés arra az egy ellenőrzésre optimalizál, nem a kritériumra. Dispatch előtt a readiness-pontot a `plan-grilling` 8. lépése adja.
- Beragadt kártya néma marad -> ezért kell az ütemezett monitor; ne csak manuálisra hagyatkozz.
- Az assignee-nek futnia kell (tmux session), különben a dispatch nem ér célba.
- **`[NN%]` PUT-frissítés NE clobberölje a címet (2026-07-02, saját hiba):** egyetlen kártyát a `GET /api/kanban/<id>` NEM ad vissza (nem-JSON) -> ha onnan olvasod a jelenlegi címet, üres string jön, és a `PUT {title: "..."}` FELÜLÍRJA az egész címet (elveszik a valós cím). Helyesen: a jelenlegi címet a `GET /api/kanban` LISTÁBÓL szűrd id-re (python), a régi `[NN%]`-t regexszel strippeld, tedd rá az újat, ÚGY PUT-old. Fail-safe: ha a base-cím üres, NE PUT-olj (különben clobber). A description-t nem érinti a title-PUT.

## Tesztfuttatás -- CSAK a fleet teszt-worktree-ből (kártya 9070461f)

A vitest suite **nem futtatható az élő installból** (`{{INSTALL_DIR}}`): hard failt dob, mert a
suite a saját checkoutja alatt ír (`store/`, `.env`, `.claude/skills/`) -- 2026-07-27-én egy éles
futás törölte a live `config-overrides.json`-t, 600->644-re írta az `.env`-et és valódi break-glass
Telegram-riasztásokat küldött.

A csábító megoldás (`/tmp` worktree) a MÁSIK csapda: onnan **7 teszt-fájl NÉMÁN SKIPPEL**, mert a
hook-registration guard helyesen elutasítja a `/tmp`-gyökerű script-utakat. Egy "14 bukó teszt"
baseline-t egyszer már minőségi hibaként követtünk, miközben 13 pusztán ez az artefakt volt.

**Ezért egyetlen belépési pont van:**
```bash
store/fleet-test.sh                      # teljes suite az állandó, nem-/tmp worktree-ből
store/fleet-test.sh src/__tests__/x.ts   # csak ezek (bármilyen vitest arg átmegy)
store/fleet-test.sh --ref <sha>          # adott commit tesztelése
```
A script idempotens: létrehozza egyszer a `{{INSTALL_DIR}}-test` worktree-t, utána újrahasznál,
a megadott commitra reseteli, és symlinkeli az élő `node_modules`-t (nincs második `npm ci`).
Ne hozz ad-hoc temp worktree-t -- pont ezt váltja ki.

**Ne pollozd a háttérbe indított futást (kártya c4590365, Peti 13835).** Ha a szemafor-sor miatt
háttérbe indítod a `store/fleet-test.sh`-t vagy a `store/marveen-land.sh`-t, ne `tail`/`sleep`/
státusz-ismétlés ciklusban várj rá -- mindkét script, amikor végez, pontosan egy inter-agent
üzenetet küld a hívó ügynöknek (verdikt + összegző sor + log-útvonal); azt az üzenetet várd meg,
ne a futást.

## Upstreammel KÖZÖS teszt-fájl bővítését ACKNOWLEDGED_CONFLICTS követi (kártya e00e7ff3)

Ha egy marveen teszt-fájl VÉGÉRE fűzöl új `describe` blokkot, és az a fájl az upstreamben is létezik,
a landolásod a saját őrünkön bukik el: az upstream ugyanoda fűz, tehát a két farok ütközik. Ez
szerkezeti, nem flake, és minden ilyen kártyán újra megtörténik. A `store/marveen-land.sh` ilyenkor
`REFUSED`-öt ad, és a `src/__tests__/fork-upstream-conflict-guard.test.ts` mondja meg, melyik fájlra.

**Kié az ütközés? Egy paranccsal eldől.** Ne kezdd a saját diffed hibáztatásával, de idegen blokknak
se minősítsd:
```bash
git fetch upstream develop
git merge-tree --write-tree <a te commitod>  upstream/develop | grep -c CONFLICT
git merge-tree --write-tree <a szülő commit> upstream/develop | grep -c CONFLICT
```
Ha a két szám különbözik, a különbség a te fájlod (mérve 2026-09-05: 50 kontra 49, és a két halmaz
diffje pontosan egy fájlt adott). Ha egyezik, a blokk pre-existing, nem a te változtatásod okozta.

**A tartozás: `ACKNOWLEDGED_CONFLICTS` bejegyzés UGYANABBAN a commitban**, a hozzá tartozó
`ACKNOWLEDGED_UPSTREAM_BLOBS` pinnel együtt. Az őr a bukás útján kiírja a beilleszthető bejegyzést ÉS
mindkét oldal hunkját -- azt olvasd, a blob-pint ne írd kézzel.

**A feloldást SZIMBÓLUMBÓL döntsd el, ne ízlésből.** Grep-eld ki, milyen függvényeket hív az upstream
blokkja, és hogy azok léteznek-e ebben a forkban UGYANAZZAL a szignatúrával. Ha nem léteznek, az
upstream oldala le sem fordulna itt -- ez mért tény, nem preferencia. Ha léteznek, valódi mérlegelés
van, és az indoklás a bejegyzés szövegébe megy.

**Kösd a bejegyzést a modulja bejegyzéséhez.** Egy teszt-fájl feloldása általában abból következik,
amit a tesztelt modulról már eldöntöttünk; írd is ezt bele, hogy egy jövőbeli átvétel a kettőt együtt
mozgassa. Teszt-fájlnál a "vedd a másik oldalt egészben" ártalmatlannak látszik, miközben csendben
lefedettséget töröl -- ez az egyetlen hely, ahol ez a lépés nem hangos.

**Mikor NEM kell:** fork-only fájlnál (az upstreamben nincs), vagy ha nem a farokba írsz, hanem olyan
régióba, amit az upstream nem érint. A biztos válasz mindig a fenti két `merge-tree` szám.

## Ellenőrzés
- Minden aktív kártyán van assignee ÉS `[NN%]` a címben.
- Done kártyát nem a készítője mozgatta.
- A stuck-monitor ütemezett feladat aktív (`/api/schedules`).
