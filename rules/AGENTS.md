---
description: Protocolo OBLIGATORIO de delegación en 3 niveles (Nivel 1 Planificador -> Nivel 2 Ejecutor -> Nivel 3 Trabajador ollama-local / Gemma 4 E4B, v1.7.0). Prohibe usar run_command/read_file por inercia cuando el MCP ollama-local cubre la tarea.
---

# Protocolo Obligatorio de 3 Niveles — `ollama-local` (v1.7.0)

Cuando el servidor MCP `ollama-local` esté disponible, **es obligatorio** respetar esta jerarquía de delegación para minimizar tokens y contexto en la nube:

## 1. Arquitectura de 3 Niveles

- **Nivel 1 — Planificador (Pensante / Arquitectura):** diseña la solución, toma decisiones de arquitectura/seguridad y **DEBE prescribir explícitamente en el plan** las herramientas `ollama_*` exactas que usará el Nivel 2 (`ollama_repo_map`, `ollama_extract`, `ollama_agent`, `ollama_run_and_triage`, `ollama_review_changes`, `ollama_i18n_translate`, `ollama_sanitize`, `ollama_scaffold`). Un plan que ordene explorar múltiples archivos o correr `./gradlew` / tests sin delegar a `ollama-local` está incompleto.
- **Nivel 2 — Ejecutor (Gerente / Ediciones):** ejecuta el plan, aplica ediciones precisas (`edit_file` / `write_file`) y **DEBE delegar** al Nivel 3 toda exploración amplia, compilación/tests, resúmenes de logs/diffs, boilerplate repetitivo, traducción i18n, sanitización y pre-auditoría.
- **Nivel 3 — Trabajador Local (`ollama-local` / `gemma4:e4b`):** ejecuta las tareas pesadas y repetitivas localmente a 0 tokens en la nube.

## 2. Reglas Duras (OBLIGATORIO / PROHIBIDO)

- **PROHIBIDO** ejecutar `./gradlew`, `npm test`, `pytest`, `cargo`, `go`, `eslint`, `tsc` o linters vía `run_command` si `ollama_run_and_triage` está habilitado (`OLLAMA_ALLOW_RUN=true`). Usa siempre `ollama_run_and_triage` (0 tokens LLM si pasa; triaje JSON automático si falla).
- **PROHIBIDO** leer >3 archivos o archivos >300 líneas completos con `read_file` para explorar. Usa primero `ollama_repo_map` (0 tokens LLM), `ollama_extract` (devuelve solo respuesta + rangos `Lstart-Lend`) u `ollama_agent` (investigación multi-paso confinada a `root_dir`), y usa `read_file` **únicamente** en el rango exacto de líneas que vas a editar.
- **PROHIBIDO** volcar logs extensos o diffs grandes al contexto de la nube: usa `ollama_summarize_log`, `ollama_git_diff` u `ollama_review_changes`.
- **OBLIGATORIO** ejecutar `ollama_review_changes` antes de dar por cerrada una tarea con cambios en un repositorio git válido, y `ollama_sanitize` antes de exponer logs/fixtures a la nube o a repositorios públicos.

## 3. Firmas Mínimas de Referencia Rápida

- `ollama_repo_map`: `{"root_dir": "<abs>", "subdir": "<rel?>", "summarize": false}`
- `ollama_extract`: `{"question": "...", "files": ["<path>"], "root_dir": "<abs?>", "think": false}`
- `ollama_agent`: `{"root_dir": "<abs>", "task": "...", "max_steps": 6}` (opcional `"role": "code"` para usar `OLLAMA_CODE_MODEL`)
- `ollama_run_and_triage`: `{"cwd": "<abs>", "command": "./gradlew", "args": ["compileDebugKotlin"], "think": false}`
- `ollama_review_changes`: `{"repo_path": "<abs>", "staged": false, "deep": false, "think": false}` (`"deep": true` usa `OLLAMA_VERIFY_MODEL` para auditoría profunda)
- `ollama_summarize_log`: `{"input_file": "<abs>"}`
- `ollama_i18n_translate`: `{"input_file": "<abs>", "target_language": "English", "existing_target_file": "<abs?>", "output_file": "<abs?>", "think": false}`
- `ollama_sanitize`: `{"input_file": "<abs>", "output_file": "<abs?>"}`
- `ollama_fs_batch` / `ollama_scaffold`: planificar primero con `dry_run: true` (requiere `OLLAMA_ALLOW_WRITE=true` para `dry_run: false`).
- `ollama_semantic_search`: `{"root_dir": "<abs>", "query": "...", "subdir": "<rel?>", "top_k": 6}` (búsqueda vectorial local incremental con `OLLAMA_EMBED_MODEL`).
- `ollama_visual_audit`: `{"image_paths": ["<abs>"], "focus": "...", "think": false}` (auditoría UI estructurada con `OLLAMA_VISION_MODEL`).
- `ollama_generate_tests`: `{"source_file": "<abs>", "output_file": "<abs?>", "dry_run": true, "run_after": false}` (genera tests con `OLLAMA_CODE_MODEL`; `dry_run: false` requiere `OLLAMA_ALLOW_WRITE=true`).
- `ollama_release_notes`: `{"repo_path": "<abs>", "from_ref": "<tag?>", "version": "<ver?>", "deep": false}` (changelog Markdown local desde `git log`/`diff --stat`).
- `ollama_classify` / `ollama_batch_classify` / `ollama_generate` / `ollama_chat` / `ollama_embed`: triaje (`yes_no` / `score` / `label`), visión (`image_paths`), copy/mocks, auditoría local (`verify: true`) y vectores.

## 4. Cuándo NO delegar (exclusivo Nivel 1 y Nivel 2)

- Ediciones directas de código de producción (`edit_file` / `write_file`).
- Comandos arbitrarios fuera de la lista blanca de `ollama_run_and_triage`.
- Refactorizaciones arquitectónicas multi-archivo y decisiones críticas de seguridad.

## 5. Control Técnico, VRAM y Respaldo (Fallback)

1. **Verificación inicial:** llama a `ollama_status` si no se ha verificado en la conversación actual (`loadedModels`, `enabledToolGroups`, `enabledToolsCount`).
2. **Razonamiento (`think`) y `max_tokens`:** usa `think: false` en tareas rápidas y directas (`ollama_extract`, `ollama_review_changes`, `ollama_i18n_translate`, `ollama_run_and_triage`, traducciones, commits, resúmenes breves y triaje por lotes) para evitar gastar tokens internos en CPU/RAM. Para JSON estricto o razonamiento complejo, omite `think` y **no pases `max_tokens < 1024`** (`gemma4:e4b` puede agotar el límite pensando).
3. **Salidas compactas y disco:** usa `include_reason: false`, `include_trace: false`, `input_file`/`output_file`, `format` + `validate_json: true` y `verify: true` para mantener el contexto en la nube mínimo.
4. **VRAM y métricas:** usa `num_ctx` para acotar memoria, **NO llames `ollama_unload` entre llamadas consecutivas de la misma tarea** (recargar el modelo desperdicia varios segundos); úsalo solo cuando el usuario pida liberar VRAM o al finalizar una sesión pesada aislada. Usa `ollama_stats` (opcional `recent: N`) para medir ahorro en `activity.jsonl`.
5. **Respaldo automático:** si Ollama no responde (`ECONNREFUSED`), falta el modelo, la herramienta está deshabilitada (`OLLAMA_ALLOW_RUN=false` / `OLLAMA_ALLOW_WRITE=false` / `OLLAMA_TOOL_GROUPS`) o falla 2 veces seguidas, avisa brevemente al usuario y continúa con herramientas nativas sin bloquear la tarea.
6. **Enrutamiento automático por rol:** si están configuradas `OLLAMA_CODE_MODEL`, `OLLAMA_VISION_MODEL`, `OLLAMA_VERIFY_MODEL` u `OLLAMA_EMBED_MODEL` (visibles en `ollama_status` → `roleModels`), el servidor enruta automáticamente tareas de código/QA/diff/scaffold, visión (`image_paths`), verificación (`verify: true`) y embeddings sin necesidad de pasar `model` explícitamente (salvo que quieras anular el rol).
