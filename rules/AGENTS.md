---
description: Protocolo OBLIGATORIO de delegación en 3 niveles (Nivel 1 Planificador -> Nivel 2 Ejecutor -> Nivel 3 Trabajador ollama-local, v1.8.0). Prohibe usar run_command/read_file por inercia cuando el MCP ollama-local cubre la tarea.
---

# Protocolo Obligatorio de 3 Niveles — `ollama-local` (v1.8.0)

Cuando el servidor MCP `ollama-local` esté disponible, **es obligatorio** respetar esta jerarquía de delegación para minimizar tokens y contexto en la nube (perfil activo recomendado: `OLLAMA_TOOL_GROUPS=core,agent,qa`, **18 herramientas**):

## 1. Arquitectura de 3 Niveles

- **Nivel 1 — Planificador (Pensante / Arquitectura):** diseña la solución, toma decisiones de arquitectura/seguridad y **DEBE prescribir explícitamente en el plan** las herramientas `ollama_*` exactas que usará el Nivel 2 (`ollama_repo_map`, `ollama_semantic_search`, `ollama_extract`, `ollama_agent`, `ollama_run_and_triage`, `ollama_review_changes`, `ollama_generate_tests`, `ollama_visual_audit`, `ollama_release_notes`, `ollama_sanitize`). Un plan que ordene explorar múltiples archivos o correr `./gradlew` / tests sin delegar a `ollama-local` está incompleto.
- **Nivel 2 — Ejecutor (Gerente / Ediciones):** ejecuta el plan, aplica ediciones precisas (`edit_file` / `write_file`) y **DEBE delegar** al Nivel 3 toda exploración amplia, búsqueda por concepto, compilación/tests, resúmenes de logs/diffs, generación de tests unitarios, auditoría visual UI, sanitización, release notes y pre-auditoría.
- **Nivel 3 — Trabajador Local (`ollama-local`):** ejecuta las tareas pesadas y repetitivas localmente a 0 tokens en la nube con enrutamiento por rol (`gemma4:e4b`, `qwen2.5-coder:7b`, `qwen2.5-coder:14b`, `nomic-embed-text`).

## 2. Reglas Duras (OBLIGATORIO / PROHIBIDO)

- **PROHIBIDO** ejecutar `./gradlew`, `npm test`, `pytest`, `cargo`, `go`, `eslint`, `tsc` o linters vía `run_command` si `ollama_run_and_triage` está habilitado (`OLLAMA_ALLOW_RUN=true`). Usa siempre `ollama_run_and_triage` (0 tokens LLM si pasa; triaje determinista inmediato si hace timeout; triaje JSON local si falla).
- **PROHIBIDO** leer >3 archivos o archivos >300 líneas completos con `read_file` para explorar. Usa primero `ollama_repo_map` (0 tokens LLM) o `ollama_semantic_search` (embeddings `nomic-embed-text`), luego `ollama_extract` (devuelve solo respuesta + rangos `Lstart-Lend`) u `ollama_agent` (investigación multi-paso acotada), y usa `read_file` **únicamente** en el rango exacto de líneas que vas a editar.
- **OBLIGATORIO** usar `ollama_semantic_search` (o `ollama_repo_map`) antes de `ollama_extract` cuando no se conozca la ruta exacta del archivo o se busque por concepto — evita errores `ENOENT`.
- **PROHIBIDO** volcar logs extensos o diffs grandes al contexto de la nube: usa `ollama_summarize_log` u `ollama_review_changes`.
- **OBLIGATORIO** ejecutar `ollama_review_changes` antes de dar por cerrada una tarea con cambios en un repositorio git válido (auto-escala a `OLLAMA_VERIFY_MODEL` / `14b` en `staged: true`, hallazgos `high` o diffs grandes), y `ollama_sanitize` antes de exponer logs/fixtures a la nube o a repositorios públicos.
- **RECOMENDADO** usar `ollama_generate_tests` para crear/ampliar tests unitarios (usa `qwen2.5-coder:14b` por defecto cuando `OLLAMA_VERIFY_MODEL` está configurado), `ollama_visual_audit` al auditar capturas UI / Compose Previews y `ollama_release_notes` (`deep: true`) para changelogs/releases.

## 3. Estrategia de Enrutamiento al Modelo Grande (`OLLAMA_VERIFY_MODEL` / `qwen2.5-coder:14b`)

- **`ollama_review_changes`:** escala automáticamente a `14b` cuando `staged: true`, hay hallazgos deterministas `high`, o el diff tiene `>= OLLAMA_AUTO_DEEP_MIN_LINES` (default `120`) líneas o `>= 4` archivos. También puedes forzarlo con `deep: true` (o evitarlo con `deep: false`).
- **`ollama_generate_tests`:** usa `14b` por defecto (`deep: true` automático si `OLLAMA_VERIFY_MODEL` está configurado).
- **`ollama_extract` (`deep: true`) y `ollama_agent` (`role: "verify"`, `max_steps: 4`):** úsalos para análisis arquitectónicos o auditorías complejas de varios archivos.
- **`ollama_release_notes` (`deep: true`) y `ollama_run_and_triage` (`deep: true`):** para síntesis de release y triaje de fallos complejos.

## 4. Firmas Mínimas de Referencia Rápida (18 tools en `core,agent,qa`)

- `ollama_repo_map`: `{"root_dir": "<abs>", "subdir": "<rel?>", "summarize": false}`
- `ollama_semantic_search`: `{"root_dir": "<abs>", "query": "...", "subdir": "<rel?>", "top_k": 6}`
- `ollama_extract`: `{"question": "...", "files": ["<path>"], "root_dir": "<abs?>", "deep": false, "think": false}`
- `ollama_agent`: `{"root_dir": "<abs>", "task": "...", "max_steps": 4, "role": "code"}` (`"role": "verify"` usa `OLLAMA_VERIFY_MODEL`)
- `ollama_run_and_triage`: `{"cwd": "<abs>", "command": "./gradlew", "args": ["compileDebugKotlin"], "deep": false, "think": false}`
- `ollama_review_changes`: `{"repo_path": "<abs>", "staged": false}` (`deep` auto-escala a `14b` en diffs grandes/staged; `"include_llm_review": false` para chequeo instantáneo 0-token)
- `ollama_generate_tests`: `{"source_file": "<abs>", "output_file": "<abs?>", "dry_run": true, "run_after": false}` (`deep: true` por defecto si hay `OLLAMA_VERIFY_MODEL`)
- `ollama_visual_audit`: `{"image_paths": ["<abs>"], "focus": "...", "think": false}`
- `ollama_release_notes`: `{"repo_path": "<abs>", "from_ref": "<tag?>", "version": "<ver?>", "deep": true}`
- `ollama_summarize_log`: `{"input_file": "<abs>"}`
- `ollama_sanitize`: `{"input_file": "<abs>", "output_file": "<abs?>"}`
- `ollama_classify` / `ollama_batch_classify` / `ollama_generate` / `ollama_stats` / `ollama_status` / `ollama_list_models` / `ollama_unload`.

*(Grupos **opt-in** fuera del default lean: añade `fs` para `ollama_fs_batch`/`ollama_scaffold`, `i18n` para `ollama_i18n_translate`, o `extra` para `ollama_chat`/`ollama_embed`/`ollama_git_diff` en `OLLAMA_TOOL_GROUPS` — o usa `all` para las 24 herramientas.)*

## 5. Cuándo NO delegar (exclusivo Nivel 1 y Nivel 2)

- Ediciones directas de código de producción (`edit_file` / `write_file`).
- Comandos arbitrarios fuera de la lista blanca de `ollama_run_and_triage`.
- Refactorizaciones arquitectónicas multi-archivo y decisiones críticas de seguridad.

## 6. Control Técnico, VRAM y Respaldo (Fallback)

1. **Verificación inicial:** llama a `ollama_status` si no se ha verificado en la conversación actual (`loadedModels`, `enabledToolGroups`, `enabledToolsCount`, `requestTimeoutMs`, `autoDeepMinLines`).
2. **Razonamiento (`think`) y `max_tokens`:** `ollama_extract`, `ollama_run_and_triage` y `ollama_review_changes` (no-deep) usan `think: false` por defecto para responder rápido. Para JSON estricto o análisis `deep: true`, omite `think` y **no pases `max_tokens < 1024`**.
3. **Salidas compactas y disco:** usa `include_reason: false`, `include_trace: false`, `input_file`/`output_file`, `format` + `validate_json: true` y `verify: true` para mantener el contexto en la nube mínimo.
4. **VRAM y métricas:** usa `num_ctx` para acotar memoria, **NO llames `ollama_unload` entre llamadas consecutivas de la misma tarea**; úsalo solo cuando el usuario pida liberar VRAM o al finalizar una sesión pesada aislada. Usa `ollama_stats` (opcional `recent: N`) para medir ahorro en `activity.jsonl`.
5. **Respaldo automático:** si Ollama no responde, falta el modelo, la herramienta está deshabilitada (`OLLAMA_ALLOW_RUN=false` / `OLLAMA_ALLOW_WRITE=false` / `OLLAMA_TOOL_GROUPS`) o falla 2 veces seguidas, avisa brevemente al usuario y continúa con herramientas nativas sin bloquear la tarea.
