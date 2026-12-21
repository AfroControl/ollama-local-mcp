# Smoke Test Checklist — `ollama-local` (v1.6.0)

Fixtures location: `<REPO_DIR>/tests/fixtures/`
- `sample_crash.log` — Kotlin/Gradle build log with error at `TasksViewModel.kt:84:21` (`syncPendingTasks`)
- `sample_code.kt` — Kotlin sample with `// TODO: mover timeout a RemoteConfig` on line 5 and hardcoded string `"Error de conexión"`
- `red_test.png` — Solid red 32×32 PNG for multimodal vision testing
- `sample_strings.xml` — Spanish Android XML strings with `translatable="false"` and `%1$s` / `%2$d` placeholders
- `sample_leaky.log` — Synthetic log with fake email, `/home/alice` path, fake API key, fake JWT, private IP, loopback `127.0.0.1`, phone, and custom codename

## Expected Checks (in a new MCP-enabled agent conversation)

| # | Check / Tool | Expected Pass Criteria |
| :- | :--- | :--- |
| 0 | Regla global `AGENTS.md` + catálogo MCP | La regla `ollama-local` está cargada y se exponen las **20** herramientas (o el subconjunto configurado en `OLLAMA_TOOL_GROUPS`). |
| 1 | `ollama_status` | `status: "running"`, `defaultModelInstalled: true` (tu modelo configurado, p. ej. `gemma4:e4b`), `loadedModels`, `enabledToolGroups` y `enabledToolsCount` presentes. |
| 2 | `ollama_generate` (`think: false`) | Responde rápido `OK` (sin texto vacío ni errores). |
| 3 | `ollama_classify` (visión `image_paths`) | Evalúa `red_test.png` en `mode: "yes_no"` y devuelve `{"answer":"yes"}`. |
| 4 | `ollama_batch_classify` (`mode: "score"`) | Evalúa 2 ítems (`1..10`), ítem informativo recibe puntaje bajo y error crítico recibe puntaje alto; `summary.errors: 0`. |
| 5 | `ollama_summarize_log` (`input_file`) | `has_error: true`, `severity: "error"`, ubica `TasksViewModel.kt:84:21` y menciona `syncPendingTasks`. |
| 6 | `ollama_agent` (multi-paso + confinamiento) | Encuentra `sample_code.kt` línea `5` (`TODO: mover timeout a RemoteConfig`) y bloquea `../../../etc/passwd` con `Access denied: path escapes root_dir`. `include_trace: true` muestra `tool_calls`. |
| 7 | `ollama_git_diff` (`task: "summary"`, `think: false`) | Devuelve `{"empty":true,...}` si no hay cambios o un resumen conciso válido si los hay. |
| 8 | `ollama_stats` (`{ "recent": 10 }`) | Reporta `total_calls`, `total_tokens`, resumen `today` (UTC) y `recent_activity` desde `activity.jsonl` sin contaminar el log. |
| 9 | `ollama_repo_map` | Devuelve mapa compacto de símbolos a 0 tokens LLM (y resumen opcional si `summarize: true`). |
| 10 | `ollama_fs_batch` (`dry_run: true`) | Planea `mkdir`/`move`/`copy` y detecta referencias sin tocar el disco; con `dry_run: false` falla si `OLLAMA_ALLOW_WRITE` no es `true`. |
| 11 | `ollama_scaffold` (`dry_run: true`) | Planea carpetas y archivos estáticos/prompted sin escribir; con `OLLAMA_ALLOW_WRITE=true` y `dry_run: false` los crea dentro de `root_dir`. |
| 12 | `ollama_i18n_translate` | Traduce `sample_strings.xml` preservando `translatable="false"` y placeholders `%1$s`/`%2$d` (`placeholder_warnings: []`). |
| 13 | `ollama_sanitize` | Redacta email, ruta `/home/[USER]`, API key, JWT, IP privada y teléfono preservando `127.0.0.1` (0 tokens LLM). |
| 14 | `ollama_run_and_triage` | Bloqueado si `OLLAMA_ALLOW_RUN` no es `true`; bloquea `bash` y `node -e`; devuelve `ok: true` (0 tokens) al pasar y `triage` JSON al fallar. |
| 15 | `ollama_extract` | Responde preguntas sobre archivos grandes devolviendo `found: true`, `answer` y `excerpts` con rangos de líneas exactos. |
| 16 | `ollama_review_changes` | Detecta determinísticamente `console.log`/`Log.d`/`println`, `TODO`/`FIXME` y posibles secretos/rutas `/home/`, más `llm_review` opcional. |
| 17 | `ollama_unload` + `ollama_status` | Descarga el modelo cargado y el `ollama_status` final confirma `loadedModels: []`. |
