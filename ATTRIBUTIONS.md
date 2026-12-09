# Köszönet

A Marveen több nyílt forrású projektre és koncepcióra épít. Ez a dokumentum azokat a forrásokat kreditálja, amelyek beépültek a kódbasebe vagy érdemi hatással voltak a tervezésre.

A Marveen saját licensze: [LICENSE](./LICENSE) (MIT).

## Becsomagolt vagy adaptált kód

### Bumblebee (ellátási-lánc biztonsági scanner)
- **Forrás**: https://github.com/perplexityai/bumblebee
- **Szerző**: Perplexity AI
- **Licensz**: Apache 2.0
- **Hol a Marveen-ben**: `seed-scheduled-tasks/bumblebee-hygiene-scan/` (a bináris, a scan profil és a beépített threat-intel katalógusok az integráció időpontjában aktuális verziójukkal)
- **Mit csinál nálunk**: heti hétfő 09:00-kor read-only leltár a telepített csomagokról, MCP konfigurációkról és kiterjesztésekről, összeillesztve a beépített ellátási-lánc fenyegetés-katalógusokkal. Csak találat esetén szól.

### Zhutov skill csomag (handoff / retrospective / skill-management)
- **Forrás**: https://artemxtech.substack.com/p/3-claude-code-skills-that-make-claude
- **Szerző**: Artem Zhutov
- **Hol a Marveen-ben**: `seed-skills/fleet-handoff/` (2026-08-26-ig `seed-skills/handoff/`, atnevezve nev-utkozes miatt a vendorolt mattpocock-productivity/handoff-fal, lasd DECISIONS.md), `seed-skills/retrospective/`, `seed-skills/skill-management/`
- **Mit csinál nálunk**: a skill-csontváz a Marveen flotta-architektúrájára adaptálva. Az 5-szekciós handoff struktúra (Goal, Current Progress, What Worked, What Didn't Work, Next Steps), a sub-agent retrospective minta, és a skill-rot életciklus-kezelés koncepció mind Zhutov csomagjából származik. A megvalósítás TypeScript-ben újraírva, integrálva a Marveen checkpoint, DREAM, memória és inter-agent message rendszereivel.

### printing-press (agent-CLI generátor)
- **Forrás**: https://github.com/mvanhorn/cli-printing-press
- **Szerző**: Mike Van Horn
- **Hol a Marveen-ben**: generátor eszközként használjuk (nem becsomagolva) -- ezzel készülnek a `skool-cli`, `aiam-blog-pp-cli`, `connectors-hu` CLI csomagok, amelyek külső API-kat csomagolnak, plus a hozzájuk tartozó Claude Code skill fájlok.

## Koncepcionális hatás (nem becsomagolt kód)

### Mark Kashef -- Claude Code-alapú AI-asszisztens architektúra
- **Forrás**: https://youtube.com/@mark_kashef
- **Hol a Marveen-ben**: a Marveen alapkoncepciója (Claude Code mint folyamatosan futó AI-asszisztens, saját Telegram-csatornával, tmux-session-alapú headless működéssel, scheduled-task-okkal). A közösség a megközelítést "Claude Claw" / "ClaudeClaw" néven hivatkozza; a Marveen első verziója is ezen a néven indult (2026-04-08), nem fork, hanem a koncepció alapján nulláról felépített saját implementáció. A névváltás Marveen-re azután történt, hogy elegendő saját megoldás (memory tiers, kanban, channel-plugin, autonómia-config, multi-agent inter-agent messaging) került be ahhoz, hogy a projekt önálló identitást viseljen.

### Karpathy CLAUDE.md alapelvek
- **Forrás**: Andrej Karpathy CLAUDE.md útmutatása (publikus)
- **Hol a Marveen-ben**: a saját gyökér `CLAUDE.md` mintareferenciája. Nem másoltunk kódot; a felépítés és a szabály-stílus Karpathy mintájából inspirálódott.

### BitterSecurity/Decepticon -- adversary-emulation profilok (kartya d6a690e8)
- **Forrás**: https://github.com/BitterSecurity/Decepticon (Apache-2.0), commit `7dc600e21ab1c95def03165ef12342174da5e8f2`
- **Hol a Marveen-ben**: `seed-fleet-agents/cybered/.claude/skills/adversary-profile-library/` (a RedHat saját skillje, nem globális)
- **Mit csinál nálunk**: a kiválasztás (melyik támadó-profil illik a mi fenyegetési modellünkhöz) a Decepticon scattered-spider, apt29, lazarus, apt41 és fin7 profiljainak elolvasásából indult. Szöveget nem másoltunk: a profilok újraírtak, a mi rendszerünkre szabottak és nyilvános advisory-kkal ellenőrzöttek. A forrást csak olvastuk (nem futtattuk, nem építettük).

### Matt Pocock -- "/handoff is my new favourite skill"
- **Forrás**: https://youtu.be/dtAJ2dOd3ko
- **Hol a Marveen-ben**: a "purpose" argumentum mint kötelező paraméter a `/fleet-handoff`-on, és a cross-agent portable design (hogy egy HANDOFF.md működjön Claude Code, Codex, Copilot CLI stb. között) Matt videós design-javaslataiból átvéve.

### Agent Beacon -- redaction corpus (kártya c1dee01d, Beacon Phase 1/1)
- **Forrás**: https://github.com/Asymptote-Labs/agent-beacon, `pkg/asymptoteobserve/privacy.go` @ `5fedb2dc716b64d0e0d48feb9a6e50f8a13e5875`
- **Szerző**: Asymptote Labs
- **Licensz**: MIT
- **Hol a Marveen-ben**: nem kerül be kód vagy regex-szöveg a repóba -- a fájlt csak OLVASTUK, read-only referenciaként, egy ideiglenes klónból (sosem futtatva/importálva). A saját három redaktorunk (`scripts/hooks/activity_memory_capture.py`, `scripts/hooks/bash-egress-guard.py`, `src/kg/store.ts`) ÚJ, SAJÁT regexeit a Beacon forrásában felsorolt vendor-prefix LISTA (melyik szolgáltatónak milyen token-prefixe van -- `AIza`, `hvs.`/`hvb.`/`hvr.`, `whsec_`, `sk_live_`/`sk_test_`/`rk_live_`/`rk_test_`, `github_pat_`, `xapp-`, `npm_`, `hf_`, PEM-blokk) és a hozzá tartozó teszt-fixture ötletek (negatív kontroll prózára, Digest/Hawk/AWS4 auth-param-lista mint külön eset) alapján írtuk meg. Ez köztudott, a szolgáltatók saját dokumentációjában is publikus tényanyag (melyik cég milyen prefixet használ), nem szerzői jogi tartalom -- az attribúció a FORRÁS MEGNEVEZÉSÉÉRT van, nem licencfeloldásért.



---

Ha hiányzó attribúciót észlelsz vagy korrekciót szeretnél, nyiss egy issue-t vagy PR-t: https://github.com/Szotasz/marveen.
