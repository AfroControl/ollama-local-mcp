---
description: Delegar tareas auxiliares de texto, visión, triaje, logs, git diffs, mapas de repo, extracción quirúrgica, scaffold/movimientos seguros, traducción i18n, sanitización, run-and-triage, pre-auditoría de cambios, investigación multi-paso local y embeddings al modelo local Gemma 4 E4B mediante el servidor MCP ollama-local (v1.6.0), con auditoría de bajo consumo de tokens.
---

# Delegación a Ollama Local (Gemma 4 E4B)

Cuando el servidor MCP `ollama-local` esté disponible, delega al modelo local (`gemma4:e4b`) las tareas auxiliares que no requieran editar archivos del codebase ni razonamiento arquitectónico complejo:

## Cuándo delegar
- **Mapa compacto del repositorio (`ollama_repo_map`):** antes de leer decenas de archivos en la nube, genera un mapa determinista (0 tokens LLM) con líneas, clases, funciones y exports (y resumen opcional con `summarize: true`).
- **Estructuras, movimientos y copias seguras (`ollama_fs_batch` / `ollama_scaffold`):** planifica (`dry_run: true` por defecto) operaciones de `mkdir`/`move`/`copy` con escaneo de referencias (`check_references: true`) o creación de boilerplate local. La escritura real (`dry_run: false`) requiere `OLLAMA_ALLOW_WRITE=true` (y respeta `OLLAMA_ALLOWED_ROOTS` si está definido).
- **Traducción i18n local (`ollama_i18n_translate`):** traduce `strings.xml` de Android o archivos JSON por lotes, preservando `translatable="false"` y claves ya traducidas (`existing_target_file`), y validando placeholders (`%1$s`, `%d`, `{name}`, `{{var}}`) de forma determinista.
- **Extracción quirúrgica (`ollama_extract`):** ante archivos muy grandes (hasta 10 por llamada), extrae solo la respuesta y rangos de líneas exactos (`L42-L55`) en JSON sin cargar el archivo completo en la nube.
- **Verificación con triaje automático (`ollama_run_and_triage`):** ejecuta comandos permitidos (`./gradlew`, `npm`, `node`, `pytest`, `cargo`, `go`, `eslint`, `tsc`, etc., sin shell). Si pasa devuelve `"ok": true` (0 tokens LLM); si falla resume el log localmente a JSON. Requiere `OLLAMA_ALLOW_RUN=true`.
- **Pre-auditoría de cambios (`ollama_review_changes`):** combina revisión determinista (0 tokens: `console.log`/`Log.d`/`println`, `TODO`/`FIXME`, posibles secretos/rutas `/home/<user>`) con revisión local de riesgos del diff antes de commitear.
- **Sanitización previa a la nube o Git (`ollama_sanitize`):** redacta de forma determinista (0 tokens LLM) emails, rutas `/home/<user>`, API keys, JWTs, claves privadas, IPs no-loopback, teléfonos y `custom_terms` antes de subir logs/fixtures a la nube o a repos públicos (auditoría LLM opcional con `use_llm_audit: true`).
- **Investigación y auditoría multi-paso de solo lectura (`ollama_agent`):** cuando haya que explorar una carpeta (`root_dir`), buscar patrones en varios archivos, cruzar `git_status`/`git_diff` con el código y generar un reporte breve (opcionalmente en `output_file`) con **0 tokens en la nube** en los pasos intermedios. Limitado estrictamente a lectura dentro de `root_dir` y `max_steps` acotado (por defecto `6`).
- **Decisiones rápidas y triaje (`ollama_classify` / `ollama_batch_classify`):** preguntas de sí/no (`mode: "yes_no"`), puntuaciones en un rango numérico (`mode: "score"`, ej. `min: 1, max: 10`), clasificación en etiquetas cerradas (`mode: "label"`), o evaluación por lotes en **una sola llamada MCP** (`ollama_batch_classify`).
- **Logs extensos (`ollama_summarize_log`):** ante logs de build, Gradle, tests o stack traces largos, resúmelos localmente a JSON compacto (`has_error`, `severity`, `primary_error`, `locations`, `summary`, `suggested_next_step`) antes de cargar detalles al contexto en la nube.
- **Git diffs y commits (`ollama_git_diff`):** usa `task: "summary"`, `"commit_message"` o `"review_risks"` sobre `repo_path` para evitar cargar diffs enormes en la nube.
- **Visión / capturas locales (`image_paths`):** adjunta `image_paths` en `ollama_generate`, `ollama_chat`, `ollama_classify` o `ollama_batch_classify` para analizar capturas de pantalla de UI, diagramas o errores visuales localmente con `gemma4:e4b`.
- **Generación y transformación de texto (`ollama_generate` / `ollama_chat`):** resúmenes, redacción, corrección de estilo, traducción, copy de UI, mensajes de commit, extracción estructurada o datos de prueba (mocks/fixtures).
- **Embeddings locales (`ollama_embed`):** cuando el usuario quiera generar vectores para búsqueda semántica local (requiere un modelo de embeddings instalado como `nomic-embed-text`).

## Cuándo NO delegar
- Tareas que requieran editar código de producción, ejecutar comandos arbitrarios, refactorizaciones multi-archivo o razonamiento arquitectónico/seguridad complejo (estas las resuelve directamente el agente principal).

## Auditoría sin aumentar el consumo de tokens
1. **Validación determinista (0 tokens de IA):** cuando la salida sea estructurada (JSON, esquemas, mocks, código), usa `format` + `validate_json: true` o valida con herramientas locales (`jq`, linter, compilador, tests) en lugar de pedir otra revisión con IA.
2. **Doble pasada 100% local (`verify: true`):** para borradores importantes donde quieras auditoría sin gastar tokens en la nube, pasa `verify: true` (y opcionalmente `verify_model`, ej. `llama3:latest`, o `verify_criteria`) para que Ollama audite y corrija localmente antes de devolver el resultado.
3. **Salidas compactas y sin relleno:** pide a `gemma4:e4b` solo el resultado final (o usa `ollama_classify` con `include_reason: false` y `ollama_agent` con `include_trace: false` por defecto) para verificar de un vistazo en el mismo turno sin rondas extra.
4. **Archivos grandes fuera del contexto en la nube (`input_file` / `output_file`):** si la entrada o la salida es extensa, usa `input_file` y/o `output_file` para que Ollama lea/escriba directo en disco y devuelva solo metadatos compactos.

## Flujo y consideraciones técnicas
1. **Verificación inicial:** Si no se ha comprobado en la conversación actual, llama primero a `ollama_status` para confirmar que Ollama está activo, qué modelos están instalados y qué hay cargado en VRAM (`loadedModels`).
2. **Control de razonamiento (`think`) y `max_tokens`:** `think` es un parámetro de nivel superior en Ollama. Usa `think: false` en tareas simples y rápidas (traducciones, commits, resúmenes breves, triaje por lotes). Para JSON estricto o tareas complejas, omite `think` (deja el comportamiento por defecto) y **no pases un `max_tokens` bajo** (`< 1024`), ya que `gemma4:e4b` puede consumir todo el límite pensando y devolver una respuesta vacía.
3. **Gestión de VRAM y estadísticas:** usa `num_ctx` si necesitas limitar la memoria y llama a `ollama_unload` (`keep_alive: 0`) cuando el usuario quiera liberar la GPU. Usa `ollama_stats` para consultar o reiniciar el conteo acumulado de tokens procesados localmente.
4. **Respaldo:** Si Ollama no está corriendo, falta `gemma4:e4b` o falta un modelo de embeddings, avisa brevemente al usuario y continúa la tarea directamente sin bloquear el flujo.
