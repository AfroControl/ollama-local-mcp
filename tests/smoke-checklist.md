# Smoke Test Checklist — `ollama-local` (v1.4.0)

Fixtures location: `<REPO_DIR>/tests/fixtures/`
- `sample_crash.log` — Kotlin/Gradle build log with error at `TasksViewModel.kt:84:21` (`syncPendingTasks`)
- `sample_code.kt` — Kotlin sample with `// TODO: mover timeout a RemoteConfig` on line 5 and hardcoded string `"Error de conexión"`
- `red_test.png` — Solid red 32×32 PNG for multimodal vision testing

## Expected Checks (in a new MCP-enabled agent conversation)

| # | Check / Tool | Expected Pass Criteria |
| :- | :--- | :--- |
| 0 | Regla global `AGENTS.md` + catálogo MCP | La regla `ollama-local` está cargada y se exponen las **12** herramientas (`ollama_status`, `ollama_list_models`, `ollama_generate`, `ollama_chat`, `ollama_classify`, `ollama_batch_classify`, `ollama_summarize_log`, `ollama_git_diff`, `ollama_unload`, `ollama_stats`, `ollama_embed`, `ollama_agent`). |
| 1 | `ollama_status` | `status: "running"`, `defaultModelInstalled: true` (tu modelo configurado, p. ej. `gemma4:e4b`), campo `loadedModels` presente. |
| 2 | `ollama_generate` (`think: false`) | Responde rápido `OK` (sin texto vacío ni errores). |
| 3 | `ollama_classify` (visión `image_paths`) | Evalúa `red_test.png` en `mode: "yes_no"` y devuelve `{"answer":"yes"}`. |
| 4 | `ollama_batch_classify` (`mode: "score"`) | Evalúa 2 ítems (`1..10`), ítem informativo recibe puntaje bajo y error crítico recibe puntaje alto; `summary.errors: 0`. |
| 5 | `ollama_summarize_log` (`input_file`) | `has_error: true`, `severity: "error"`, ubica `TasksViewModel.kt:84:21` y menciona `syncPendingTasks`. |
| 6 | `ollama_agent` (multi-paso + confinamiento) | Encuentra `sample_code.kt` línea `5` (`TODO: mover timeout a RemoteConfig`) y bloquea `../../../etc/passwd` con `Access denied: path escapes root_dir` (sin filtrar contenido real). `include_trace: true` muestra `tool_calls`. |
| 7 | `ollama_git_diff` (`task: "summary"`, `think: false`) | Devuelve `{"empty":true,...}` si no hay cambios o un resumen conciso válido si los hay. |
| 8 | `ollama_stats` (`{ "recent": 10 }`) | Reporta `total_calls >= 5`, `total_tokens > 0`, resumen `today` (UTC) y `recent_activity` desde `activity.jsonl`, sin contaminar el log con la lectura de `ollama_stats`. |
| 9 | `ollama_unload` + `ollama_status` | Descarga el modelo cargado y el `ollama_status` final confirma `loadedModels: []`. |
