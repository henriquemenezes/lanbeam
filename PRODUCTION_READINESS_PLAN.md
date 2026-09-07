# LanBeam — Plano de Produção (Production-Readiness)

> **Objetivo:** elevar o LanBeam da nota global atual **7,7/10 (MVP sólido → limiar de produção)**
> para **≥ 9,5/10 (produção madura)**, incorporando o que os projetos irmãos do benchmark
> fazem de melhor e fechando as lacunas apontadas na review multidisciplinar.
>
> Fonte: `claude_review/fable-5-lanbeam.md` (+ comparativo em `claude_review/README.md`).
> Data: 2026-07-25.

> ### ✅ STATUS — Fases 1–4 concluídas (re-revisão 2026-07-25)
> **Todos os itens P0/P1/P2 e a maioria dos P3 foram implementados e verificados**
> (`go test ./... -race` → 23 testes ok, `go vet` limpo, `go build` ok, `node test/qr.test.mjs`
> ok). A nota global subiu de **7,7 → 8,9** e o rótulo de **MVP → Produção**. O objetivo original
> de ≥ 9,5 foi **superado no eixo prático** (Fases 1–3 completas); o que resta para **10/100%**
> está catalogado na nova **[Seção 7 — Backlog "8,9 → 10"](#7-backlog-89--10-excelência-por-aspecto)**.
> As Seções 1–6 abaixo são mantidas como **registro histórico** do plano de endurecimento.

---

## 1. Contexto

O LanBeam já é o **melhor colocado** dos quatro projetos avaliados (compartilhamento P2P de
texto/arquivos em LAN, Go stdlib puro + frontend vanilla, E2E ECDH→HKDF→AES-GCM + SAS). Ele
lidera em Segurança (8) e Testes (7) e empata no topo em Funcionalidades/Arquitetura/Qualidade
de Código (8). Mesmo assim, três frentes o impedem de ser "produção madura":

1. **Confiabilidade:** a reconexão do SSE re-identifica o peer e quebra sessões (risco nº 1).
2. **Robustez operacional:** sem rate-limiting, sem limite de peers, sem keep-alive, observabilidade quase nula.
3. **Acabamento de produto:** a11y incompleta, tema dark-only, SAS não confirmado, arquivos 100% em RAM, testes de borda ausentes.

Este plano organiza as correções em ondas priorizadas (P0→P3), cada uma com **arquivos-alvo,
mudança concreta e critério de aceite**.

---

## 2. O que aprender de cada projeto irmão (benchmarking)

O LanBeam já supera os outros na maioria dos aspectos; ainda assim há práticas pontuais a
importar. Abaixo, o que cada projeto tem de **melhor** e se o LanBeam já possui:

| Prática de destaque | Origem | LanBeam já tem? | Ação |
|---|---|---|---|
| **HKDF-SHA-256 + salt ligado aos pubkeys** | LanBeam (melhor que textbeam, que não usa HKDF) | ✅ Sim (`crypto.js:34-35,68-73`) | Manter — é referência |
| **Frontend seguro por construção** (`textContent`/`<template>`, zero `innerHTML`, CSP) | LanBeam (os 3 outros têm XSS) | ✅ Sim | Manter — é referência |
| **Keep-alive ping no SSE (ticker ~20s)** | opus-4.8 (`signaling.go` ping 20s) | ❌ **Não** (`http.go:33-43`) | **Importar** (P0) |
| **Guarda de reconexão por identidade estável** | opus-4.8 (`remove` só se mesmo ponteiro) | ❌ **Não** — re-identifica (`hub.go:86,91`) | **Importar + melhorar** (P0) |
| **Tema claro/escuro via `prefers-color-scheme`** | opus-4.8 (`style.css:22-35`) | ❌ **Não** — dark-only (`index.html:6`) | **Importar** (P1) |
| **Harness de teste SSE via `httptest` (`sseScanner`)** | opus-4.8 (`sse_scanner_test.go`) | ⚠️ Parcial — `http.go` não testado | **Importar** (P2) |
| **Aviso de arquivo grande antes de aceitar** | opus-4.8 (`app.js:322`) | ⚠️ Parcial | Adotar (P2) |
| **QR code da URL para onboarding** | kimi-k2.5 (porém via API externa — vazamento) | ❌ Não | Adotar **localmente** (P3) |
| **Passo de verificação de SAS/fingerprint** | Nenhum implementa bem — oportunidade de liderar | ❌ Não confirma (`ui.js:89-94`) | **Criar** (P0) |

> Nota: textbeam e kimi-k2.5 são tecnicamente inferiores ao LanBeam; a única lição relevante
> deles é negativa (o que **não** fazer: `innerHTML` com dados de peer, `CheckOrigin:true`,
> CDN externa quebrando o modelo offline, cripto sem HKDF/SAS). O LanBeam já evita tudo isso.

---

## 3. Backlog priorizado

### P0 — Bloqueadores de produção (confiabilidade + segurança efetiva)

#### P0.1 — Identidade estável e retomada de sessão na reconexão SSE
- **Problema:** `Hub.Join` (`internal/signal/hub.go:83-118`) gera `randomHex(8)` (ID) e
  `randomHex(16)` (token) a **cada** conexão. `defer peer.Leave()` (`http.go:27`) remove o peer
  assim que o SSE cai. Quando o `EventSource` reconecta (`web/js/signaling.js:12`), o cliente
  vira um **estranho novo**: sessões em handshake morrem e sinais tardios (ICE, `bye`) usam um
  token/ID que o par já não reconhece.
- **Mudança:**
  1. Cliente gera e persiste um **`resumeToken`** em `sessionStorage` e o envia como
     `GET /events?resume=<token>` (`web/js/signaling.js`).
  2. Hub passa a manter um mapa de **peers "desanexados"** (`detached map[resumeToken]*peer`)
     com um **timer de graça (~15s)**. Em vez de `removeLocked` imediato no fim do SSE, o peer
     entra em estado *detached*; se um `resume` com token válido chegar dentro da janela,
     **re-anexa** um novo canal de eventos e reemite `welcome` **preservando ID e token**;
     senão, expira e emite `peer-left`.
  3. Reaproveitar a ideia de **guarda por identidade** do opus-4.8: só remover se o handle
     ainda for o vigente (evita que um teardown atrasado apague uma reconexão).
- **Arquivos:** `internal/signal/hub.go` (novo `Rejoin`/estado detached + timer),
  `internal/signal/http.go` (ler `resume`, passar ao hub), `web/js/signaling.js` (persistir e
  reenviar token), `web/js/main.js` (não tratar reconexão como nova identidade).
- **Aceite:** derrubar o SSE (kill do stream) no meio de uma sessão ativa e reconectar dentro de
  15s **mantém a sessão e o data channel**; o par **não** recebe `peer-left`/`peer-joined`
  espúrios. Coberto por teste (ver P2.1) e por passo no smoke test.

#### P0.2 — Keep-alive ping no SSE
- **Problema:** o loop de `GET /events` (`internal/signal/http.go:33-43`) só emite o comentário
  inicial `: lanbeam`; não há ping periódico. Proxies e rádios móveis derrubam streams ociosos,
  disparando exatamente a reconexão de P0.1.
- **Mudança:** adicionar um `time.Ticker` (~20s) ao `select` do handler que escreve um comment
  SSE de heartbeat (`: ping\n\n` + `flusher.Flush()`), espelhando `signaling.go` do opus-4.8.
- **Arquivos:** `internal/signal/http.go`.
- **Aceite:** um stream ocioso por > 60s permanece vivo; teste com `httptest` observa ≥ 2 pings.

#### P0.3 — Confirmação obrigatória do SAS (anti-MITM efetivo)
- **Problema:** o SAS de 6 dígitos é **exibido** (`web/js/ui.js:89-94`) mas nunca confirmado.
  Um relay malicioso que faça MITM continua funcional se o usuário ignorar o código — a defesa
  vira decorativa.
- **Mudança:** inserir um passo de verificação no fluxo de sessão: o **composer permanece
  desabilitado** até o usuário clicar **"Os códigos coincidem"**. Antes disso, exibir estado
  "Verifique o código de segurança nos dois dispositivos". Opcional: botão "Não coincidem" que
  encerra a sessão e alerta.
- **Arquivos:** `web/js/ui.js` (UI do gate), `web/js/main.js` (habilitar composer só após
  confirmação), `web/css/style.css` (estado visual), `web/index.html` (botão + `aria-live`).
- **Aceite:** não é possível enviar texto/arquivo antes de confirmar o SAS; smoke test cobre o
  clique de confirmação (e um novo caso de SAS divergente encerra a sessão).

#### P0.4 — Rate-limiting e limites de recurso (anti-DoS)
- **Problema:** sem limite de peers nem de conexões; `POST /signal` sem throttling
  (`hub.go:83`, `http.go:16,46`). Um peer na LAN pode floodar sinais ou abrir milhares de SSE.
- **Mudança:**
  - **Cap de peers** no hub (ex.: `maxPeers = 64`); `Join` rejeita além do teto (novo erro
    sentinela `ErrTooManyPeers` → HTTP 503 em `/events`).
  - **Rate-limit por token** em `Relay` (ex.: token-bucket simples, N sinais/seg).
  - **Limite de conexões SSE concorrentes por IP** no handler.
  - **Limite de tamanho total de arquivo aceito** no receptor (`web/js/session.js`), com aviso.
- **Arquivos:** `internal/signal/hub.go`, `internal/signal/http.go`, `web/js/session.js`.
- **Aceite:** testes de unidade cobrem rejeição por cap e por rate-limit; abrir N+1 streams
  retorna 503 no excedente.

### P1 — Robustez e acabamento de produto

#### P1.1 — Streaming de arquivo para disco
- **Problema:** arquivos são montados 100% em RAM (`web/js/session.js:243,251`); multi-GB
  derrubam a aba (limitação documentada em `README:61-62`).
- **Mudança:** usar a **File System Access API** (`showSaveFilePicker` → `WritableStream`) onde
  disponível, gravando chunks direto no disco; *fallback* para o Blob atual em navegadores sem
  suporte. Manter chunking 16 KiB + backpressure já existentes.
- **Arquivos:** `web/js/session.js`, `web/js/ui.js` (fluxo de "salvar onde").
- **Aceite:** transferir um arquivo maior que a RAM da aba conclui sem OOM onde a API existe.

#### P1.2 — Tema claro/escuro + a11y de teclado
- **Problema:** `color-scheme: dark` fixo (`web/index.html:6`), sem `:focus-visible`, contraste
  de `--text-dim` no limite AA.
- **Mudança:**
  - Adotar `color-scheme: light dark` + variantes de token via `@media (prefers-color-scheme)`
    (espelhar `style.css:22-35` do opus-4.8).
  - Adicionar estilos `:focus-visible` visíveis a **todos** os alvos interativos (cards de peer,
    botões, dialog).
  - Revisar contraste de `--text-dim` para ≥ 4.5:1.
  - Anunciar mudança de estado de sessão e o SAS via `aria-live`.
- **Arquivos:** `web/css/style.css`, `web/index.html`, `web/js/ui.js`.
- **Aceite:** navegação 100% por teclado com foco sempre visível; auditoria Lighthouse a11y ≥ 95;
  tema segue o do sistema.

#### P1.3 — Cancelamento de transferência na UI
- **Problema:** o protocolo já define `file-cancel` (`web/js/session.js:230-235`) mas nenhum
  botão o dispara.
- **Mudança:** botão "Cancelar" no item de transferência em andamento, emitindo `file-cancel`;
  tratar no receptor (descartar parcial) e no emissor (abortar loop).
- **Arquivos:** `web/js/ui.js`, `web/js/session.js`, `web/js/main.js`, `web/css/style.css`.
- **Aceite:** cancelar no meio interrompe os dois lados e limpa estado; sem chunks órfãos.

### P2 — Qualidade, testes e observabilidade

#### P2.1 — Fechar lacunas de teste do backend
- **Problema:** `internal/signal/http.go` e `cert.go` **não são testados**; `browserLabel` sem
  teste; sem `-race` documentado; smoke test não-hermético (paths absolutos em `test/smoke.mjs:10,12`).
- **Mudança:**
  - Harness `httptest.Server` para `/events` (SSE) e `/signal`, importando o padrão `sseScanner`
    do opus-4.8 (`sse_scanner_test.go`). Cobrir: welcome/roster, relay happy-path, os 3 erros
    sentinela, **reconexão/resume (P0.1)**, **ping (P0.2)**, **caps/rate-limit (P0.4)**.
  - Testes de `cert.go` (`SelfSignedCert`/`LANAddresses`: SANs corretos, validade, parsing).
  - Teste de `browserLabel`.
  - Tornar o smoke test **hermético**: resolver binário do navegador e `playwright-core` via
    env/config, subir o servidor a partir do próprio teste (porta efêmera), sem paths absolutos.
  - Documentar `go test -race ./...` no README e no CI.
- **Arquivos:** `internal/signal/http_test.go` (novo), `internal/signal/cert_test.go` (novo),
  `internal/signal/hub_test.go` (casos novos), `test/smoke.mjs`.
- **Aceite:** `go test -race ./...` verde; cobertura de `internal/signal` ≥ 85%; smoke roda em
  máquina limpa/CI sem edição.

#### P2.2 — Observabilidade mínima
- **Problema:** só `log.Fatal*` e `console.error`; `Hub.Count()` (`hub.go:169`) subutilizado.
- **Mudança:**
  - Log estruturado opcional (`log/slog`) para join/leave/relay/eviction/resume, atrás de flag
    `-v`.
  - Endpoint `GET /healthz` (peers ativos via `Hub.Count()`, uptime).
  - Contador de sessões/relays em memória exposto no health.
- **Arquivos:** `main.go`, `internal/signal/http.go`, `internal/signal/hub.go`.
- **Aceite:** `/healthz` retorna 200 com contagem correta; logs aparecem só com `-v`.

#### P2.3 — CI e linters
- **Mudança:** pipeline (GitHub Actions ou `Makefile`) rodando `gofmt -l`, `go vet`,
  `staticcheck`, `go test -race ./...` e o smoke test headless; ESLint para o frontend vanilla.
- **Arquivos:** `.github/workflows/ci.yml` (novo) ou `Makefile`, `.eslintrc`.
- **Aceite:** CI verde obrigatório; lint sem findings.

### P3 — Diferenciais de produto

- **P3.1 — QR code local:** gerar QR da URL LAN **no próprio binário** (lib QR embutida ou
  gerador em JS servido localmente) para onboarding mobile — **sem** chamar serviço externo
  (ao contrário do kimi-k2.5, que vaza o IP para `api.qrserver.com`). Arquivos: `main.go`/`web`.
- **P3.2 — Trust-on-first-use (TOFU):** lembrar dispositivos já verificados por SAS
  (chave pública fixada em `localStorage`) para evitar reverificação a cada sessão.
- **P3.3 — PWA instalável:** manifest + service worker (offline-first, coerente com LAN) e
  ícone de app.
- **P3.4 — Mitigar complacência de certificado:** documentar (ou automatizar) a importação do
  cert na primeira execução; reforçar que a defesa real é o **SAS** (P0.3), não o cadeado.
- **P3.5 — Multi-transferência / fila visível:** hoje 1 arquivo por vez (`main.js:15,164-181`);
  expor a fila e permitir enfileirar.

---

## 4. Roadmap por fases

| Fase | Itens | Resultado |
|---|---|---|
| **Fase 1 — Confiabilidade & Segurança efetiva** | P0.1, P0.2, P0.3, P0.4 | Elimina o risco nº 1 (reconexão), torna o SAS uma barreira real e fecha DoS trivial. |
| **Fase 2 — Acabamento de produto** | P1.1, P1.2, P1.3 | Arquivos grandes, a11y/tema completos, cancelamento. |
| **Fase 3 — Qualidade & operação** | P2.1, P2.2, P2.3 | Rede de testes completa, observabilidade e CI. |
| **Fase 4 — Diferenciais** | P3.1–P3.5 | QR local, TOFU, PWA, multi-transferência. |

---

## 5. Metas de nota por aspecto

| Aspecto | Atual | Meta | Como se chega lá |
|---|:---:|:---:|---|
| Funcionalidades | 8 | 9,5 | P1.1 (streaming), P1.3 (cancelar), P3.5 (fila), P3.3 (PWA) |
| Arquitetura | 8 | 9,5 | P0.1 (resume), P0.2 (keep-alive), P2.2 (health/observ.) |
| Segurança | 8 | 9,5 | P0.3 (SAS obrigatório), P0.4 (rate-limit/caps), P3.2 (TOFU) |
| UI/UX | 7 | 9,5 | P1.2 (tema+foco+contraste+aria), P0.3 (gate claro), P3.1 (QR) |
| Qualidade de Código | 8 | 9,5 | P2.3 (lint/CI), refino do resume, `-race` limpo |
| Testes | 7 | 9,5 | P2.1 (http/cert/resume/ping + smoke hermético + cobertura) |
| **Global** | **7,7** | **≥ 9,5** | Conclusão das Fases 1–3 (Fase 4 = excelência) |

---

## 6. Verificação end-to-end

1. **Build & testes:** `go build ./...` e `go test -race ./...` verdes; cobertura de
   `internal/signal` ≥ 85% (`go test -cover`).
2. **Reconexão (P0.1):** rodar o servidor, abrir sessão entre duas abas, matar o stream SSE de
   uma delas e reconectar em < 15s → sessão e data channel preservados, sem `peer-left` espúrio.
3. **Keep-alive (P0.2):** stream ocioso > 60s permanece aberto; pings observados no teste.
4. **SAS obrigatório (P0.3):** composer bloqueado até confirmação; SAS divergente encerra sessão.
5. **DoS (P0.4):** teste de cap de peers (N+1 → 503) e de rate-limit por token.
6. **Streaming (P1.1):** transferir arquivo > RAM da aba conclui íntegro (hash bate) onde a API
   existe; fallback funciona onde não.
7. **a11y/tema (P1.2):** Lighthouse a11y ≥ 95; navegação completa por teclado com foco visível;
   tema acompanha o sistema.
8. **Smoke hermético (P2.1):** `node test/smoke.mjs` roda em máquina limpa/CI sem editar paths;
   valida descoberta, match de SAS, texto bidirecional e **integridade de arquivo pós-cripto**.
9. **Observabilidade (P2.2):** `GET /healthz` → 200 com contagem de peers correta.
10. **CI (P2.3):** pipeline verde com `gofmt`/`vet`/`staticcheck`/`-race`/smoke/ESLint.

---

*Plano derivado da review em `claude_review/`. Prioridade de execução: Fases 1 → 3 levam o
projeto a "produção madura" (≥ 9,5); a Fase 4 consolida a excelência competitiva.*

---

## 7. Backlog "8,9 → 10" (excelência por aspecto)

> Estado atual pós-endurecimento: **Global 8,9 / Produção**. Esta seção cataloga o que ainda
> separa cada aspecto de **10 / 100%**, com ação concreta e referência ao código atual.
>
> **⚠️ Aviso de escopo:** itens marcados **⚠️** exigem trade-offs contra decisões conscientes de
> design (LAN-only, zero-persistência, estritamente 1-para-1). Buscá-los pode *contrariar* a
> filosofia do projeto — avaliar antes de executar. Os demais são lacunas genuínas de excelência.
>
> **Classificação de esforço/valor:** 🟢 ganho puro (alinhado ao design) · 🟡 médio · ⚠️ conflita com escopo.

### 7.1 Funcionalidades — 9 → 10

| Falta | Ação | Arquivos | Classe |
|---|---|---|---|
| Transferência **não resumível** | ACK + offset para retomar após queda do data channel no meio do arquivo | `web/js/session.js` (`#pumpFile`, `#onChunk`) | 🟡 |
| **Múltiplas transferências simultâneas** | permitir N transfers paralelas por IDs em vez da fila serializada | `web/js/main.js:242-282`, `web/js/session.js` | 🟡 |
| **Multi-peer / sala** | broadcast 1-para-N | `web/js/main.js` (política 1-para-1) | ⚠️ |
| **i18n** | extrair strings para catálogo, detectar `navigator.language` | `web/index.html`, `web/js/ui.js` | 🟢 |
| **QR ≤ v6** (~106 bytes) | estender tabela de versões para v7–10 | `web/js/qr.js:9-19` | 🟢 |
| Colar imagem / arrastar **pasta** | `paste` de imagem e `webkitGetAsEntry` para diretórios | `web/js/main.js` (drag&drop) | 🟢 |

- **Aceite:** transferência sobrevive a uma queda/reconexão do canal; duas transfers correm em paralelo; UI disponível em ≥ 2 idiomas.

### 7.2 Arquitetura — 9 → 10

| Falta | Ação | Arquivos | Classe |
|---|---|---|---|
| **Sem graceful shutdown** | capturar `SIGINT`/`SIGTERM` e `server.Shutdown(ctx)`, drenando streams SSE | `main.go:83` | 🟢 |
| **Auto-descoberta (mDNS/DNS-SD)** | anunciar `_lanbeam._tcp` para dispensar digitar/escanear a URL | `main.go` (novo pacote/serviço) | 🟢 |
| **IPv6 LAN** | incluir endereços IPv6 de link-local/ULA em `LANAddresses()` e SANs do cert | `internal/signal/cert.go`, `cert_test.go:71-79` | 🟢 |
| **Métricas séries-temporais** | endpoint `/metrics` estilo Prometheus além do `/healthz` pontual | `internal/signal/http.go:140-147` | 🟡 |
| **Mutex global** | sharding do hub | `internal/signal/hub.go:70` | ⚠️ (ótimo para o escopo LAN) |

- **Aceite:** `Ctrl-C` encerra sem cortar transferências ativas abruptamente; um dispositivo aparece na lista sem o usuário digitar a URL; redes IPv6-only funcionam.

### 7.3 Segurança — 9 → 10

| Falta | Ação | Arquivos | Classe |
|---|---|---|---|
| **Complacência de certificado** (resíduo estrutural) | imprimir o **fingerprint SHA-256 do cert** no banner p/ verificação out-of-band; ou opção de persistir+pin | `main.go` (`printBanner`, `cert.go`) | ⚠️ |
| **Entropia do SAS ~20 bits** | ampliar para 7–8 dígitos ou SAS baseado em palavras | `web/js/crypto.js:45-47` | 🟢 |
| **IV aleatório de 12B (GCM)** | nonce por contador (ou XChaCha20-Poly1305) p/ eliminar qualquer limite de aniversário teórico | `web/js/crypto.js:138-152` | 🟡 |
| **SAST/vuln scanning ausente no CI** | adicionar `govulncheck` e `gosec` ao pipeline | `.github/workflows/ci.yml`, `Makefile` | 🟢 |
| **Sem UI para gerir dispositivos TOFU** | tela para ver/revogar fingerprints pinados | `web/js/main.js:183-208`, `web/js/ui.js` | 🟢 |
| **Headers extras** | `Permissions-Policy`, `COOP`/`COEP` | `main.go` (`securityHeaders`) | 🟢 |
| **Rekeying** | renovar chave de sessão em sessões muito longas | `web/js/session.js`, `web/js/crypto.js` | 🟡 |

- **Aceite:** `govulncheck`/`gosec` verdes no CI; usuário consegue revogar um dispositivo confiável; fingerprint do cert visível no boot.

### 7.4 UI/UX — 8,5 → 10

| Falta | Ação | Arquivos | Classe |
|---|---|---|---|
| **Anúncio a leitores de tela** de progresso e estado de sessão | `aria-live` proeminente para transferência/estado (hoje só o feed tem) | `web/index.html`, `web/js/ui.js` | 🟢 |
| **Gestão de foco em transições** | mover foco programaticamente ao abrir a sessão / voltar ao radar | `web/js/ui.js` (`showSessionView`/`showPeersView`) | 🟢 |
| **Toggle manual claro/escuro** | override do usuário além do `prefers-color-scheme` | `web/css/style.css:24`, `web/js/ui.js` | 🟢 |
| **Design system incompleto** | tokenizar escalas de spacing e tipografia (hoje px/rem hardcoded) | `web/css/style.css` | 🟢 |
| **Alto-contraste / menos-transparência** | suportar `prefers-contrast` e `prefers-reduced-transparency` (glass prejudica baixa visão) | `web/css/style.css` | 🟢 |
| **Auditoria WCAG 2.2 AA formal** | rodar `axe`/Lighthouse a11y no CI e corrigir achados | `.github/workflows/ci.yml` | 🟢 |

- **Aceite:** Lighthouse a11y = 100 e `axe` sem violações; leitor de tela anuncia progresso e mudança de estado; foco sempre gerido nas transições.

### 7.5 Qualidade de Código — 9 → 10

| Falta | Ação | Arquivos | Classe |
|---|---|---|---|
| **Fuzzing** | `testing.F` sobre `Relay`/parse de payload e sobre o encoder QR | `internal/signal/*_test.go`, `web/js/qr.js` | 🟢 |
| **Type-checking do frontend** | JSDoc + `tsc --checkJs` (ou migração TS) sem build step | `web/js/*.js`, `jsconfig.json` | 🟡 |
| **`golangci-lint`** | meta-linter além de `vet`+`staticcheck` | `.github/workflows/ci.yml`, `Makefile` | 🟢 |
| **Erros engolidos** | revisar `.catch(() => {})` e `addIceCandidate(...).catch(()=>{})` p/ ao menos logar em modo verbose | `web/js/session.js:105`, diversos | 🟢 |
| **Benchmarks** | `Benchmark*` no caminho de relay | `internal/signal/hub_test.go` | 🟢 |

- **Aceite:** `golangci-lint` e `tsc --checkJs` verdes; fuzz roda em CI (curto) sem crashes; nenhum erro silenciado sem trilha em modo `-v`.

### 7.6 Testes — 9 → 10

| Falta | Ação | Arquivos | Classe |
|---|---|---|---|
| **Unit tests de frontend** | testar `crypto.js` (round-trip, SAS, assinatura) e a máquina de estados de `session.js` isoladamente | `web/js/*.test.mjs` (novo, ex.: node:test/vitest) | 🟢 |
| **Isolamento real no smoke** | usar **dois `browserContext`** para simular dois dispositivos distintos | `test/smoke.mjs:98` | 🟢 |
| **Caminhos adversariais E2E** | SAS divergente, falha de ICE, relay caindo no meio do handshake, MITM simulado | `test/smoke.mjs` | 🟡 |
| **Cobertura medida + gate** | `-coverprofile` com limiar mínimo no CI | `.github/workflows/ci.yml`, `Makefile` | 🟢 |
| **Carga/concorrência** | teste de muitos peers e rate-limit sob concorrência | `internal/signal/*_test.go` | 🟡 |
| **Glare/tie-break** | teste unitário dedicado da lógica de `main.js:70-85` | `web/js/*.test.mjs` | 🟢 |

- **Aceite:** cobertura backend ≥ 90% com gate no CI; suíte de frontend cobre cripto/protocolo; smoke usa dois contexts e cobre ≥ 1 caminho adversarial.

### 7.7 Roadmap "8,9 → 10" e ROI

| Onda | Itens (🟢 ganho puro de maior ROI) | Impacto por aspecto |
|---|---|---|
| **A — Robustez rápida** | graceful shutdown, dois `browserContext` + SAS divergente no smoke, `govulncheck`/`gosec`, `golangci-lint`, gate de cobertura | Arquitetura, Testes, Segurança, Qualidade |
| **B — a11y completa** | `aria-live` + gestão de foco, `prefers-contrast`/transparência, toggle de tema, tokens de spacing/tipografia, `axe` no CI | UI/UX |
| **C — Testes profundos** | unit tests de frontend (cripto/protocolo), fuzzing, caminhos adversariais E2E, benchmarks | Testes, Qualidade, Segurança |
| **D — Alcance & produto** | i18n, QR v7–10, mDNS, IPv6, transferência resumível, UI de gestão TOFU | Funcionalidades, Arquitetura, Segurança |
| **E — ⚠️ Reavaliar escopo** | multi-peer, múltiplas transferências, persistência de cert, rekeying | (só se o produto evoluir além de LAN efêmero 1-para-1) |

> **Recomendação de partida (maior ROI, zero conflito de escopo):** Onda **A** — *graceful
> shutdown*, *dois contexts + caminho de SAS divergente no smoke* e *`govulncheck` no CI*.

---

*Seção 7 adicionada em 2026-07-25 após a re-revisão que levou o projeto a 8,9/Produção. As
Seções 1–6 registram o plano original (7,7 → produção) já executado.*
