import { SYSTEM_PROMPT } from "../../../lib/prompt";
import { retrieve } from "../../../lib/retrieve";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

// Modelos gratuitos de OpenRouter en orden de preferencia. Los modelos :free
// comparten cupo y cambian con el tiempo, así que además de esta lista corta se
// consulta el catálogo público para usar cualquier otro modelo gratuito vigente.
const PREFERRED_FREE_MODELS = [
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "nvidia/nemotron-3.5-lightning:free",
];

const MAX_ATTEMPTS = 4;
const MAX_QUESTION_LENGTH = 2000;
const CATALOG_TTL_MS = 60 * 60 * 1000;
// Un modelo gratuito puede quedarse "pensando" sin enviar nada: se corta el
// intento para pasar al siguiente antes de que Vercel mate la función.
const ATTEMPT_TIMEOUT_MS = 18000;
const TOTAL_BUDGET_MS = 45000;

// Caché del catálogo de modelos gratuitos. Vive en el módulo, así que se
// reutiliza entre peticiones mientras la función siga "caliente" en Vercel.
let catalogCache = { at: 0, ids: [] };

async function liveFreeModels() {
  if (Date.now() - catalogCache.at < CATALOG_TTL_MS) {
    return catalogCache.ids;
  }

  try {
    const response = await fetch(OPENROUTER_MODELS_URL, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });

    if (!response.ok) return catalogCache.ids;

    const data = await response.json();
    const ids = (data?.data || [])
      .filter(
        (model) =>
          typeof model?.id === "string" &&
          model.id.endsWith(":free") &&
          !model.id.includes("toolcall"),
      )
      .sort(
        (a, b) =>
          (b?.context_length || 0) - (a?.context_length || 0),
      )
      .map((model) => model.id);

    if (ids.length > 0) {
      catalogCache = { at: Date.now(), ids };
    }

    return ids;
  } catch {
    return catalogCache.ids;
  }
}

async function modelChain() {
  const preferred = (process.env.OPENROUTER_MODEL || "").trim();
  const live = await liveFreeModels();

  // Si el catálogo respondió, se ignora un modelo configurado que ya no exista
  // (por ejemplo, uno gratuito que OpenRouter retiró).
  const preferredIsUsable = preferred.length > 0 && (live.length === 0 || live.includes(preferred));

  const chain = [
    preferredIsUsable ? preferred : "",
    ...PREFERRED_FREE_MODELS,
    ...live,
  ].filter((model) => typeof model === "string" && model.length > 0);

  return [...new Set(chain)].slice(0, MAX_ATTEMPTS);
}

function uniqueSources(fragments) {
  const sources = [];
  const seen = new Set();

  for (const fragment of fragments) {
    const key = `${fragment.source}|${fragment.heading}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({ title: fragment.source, heading: fragment.heading });
  }

  return sources;
}

export async function POST(request) {
  let body;

  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: "La solicitud no es válida." },
      { status: 400 },
    );
  }

  const question =
    typeof body?.question === "string" ? body.question.trim() : "";

  if (!question) {
    return Response.json(
      { error: "Escribe una consulta antes de enviarla." },
      { status: 400 },
    );
  }

  if (question.length > MAX_QUESTION_LENGTH) {
    return Response.json(
      {
        error: `La consulta es demasiado larga. Usa máximo ${MAX_QUESTION_LENGTH} caracteres.`,
      },
      { status: 400 },
    );
  }

  const apiKey = process.env.OPENROUTER_API_KEY;

  if (!apiKey) {
    return Response.json(
      {
        error:
          "El servidor no tiene configurada la variable de entorno OPENROUTER_API_KEY. En Vercel: Project Settings → Environment Variables.",
      },
      { status: 500 },
    );
  }

  const fragments = retrieve(question, 6);
  const context =
    fragments.length > 0
      ? fragments
          .map(
            (fragment) =>
              `### ${fragment.source} — ${fragment.heading}\n${fragment.text}`,
          )
          .join("\n\n---\n\n")
      : "(No se encontraron fragmentos del corpus relacionados con esta consulta.)";

  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "system",
      content: `Fragmentos del corpus normativo recuperados para esta consulta. Usa solo esta información y cita la norma y el artículo:\n\n${context}`,
    },
    { role: "user", content: question },
  ];

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;

      const send = (payload) => {
        if (closed) return;
        controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
      };

      const finish = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // El cliente ya cerró la conexión.
        }
      };

      // Las fuentes no dependen del modelo: se envían de inmediato.
      send({ type: "sources", sources: uniqueSources(fragments) });

      let answered = false;
      let authFailed = false;
      const startedAt = Date.now();

      try {
        for (const model of await modelChain()) {
          if (Date.now() - startedAt > TOTAL_BUDGET_MS) break;

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);
          let upstream;

          try {
            upstream = await fetch(OPENROUTER_URL, {
              method: "POST",
              signal: controller.signal,
              headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
                "HTTP-Referer":
                  process.env.NEXT_PUBLIC_SITE_URL ||
                  "https://derechos-de-dise-adores-de-moda-eml.vercel.app",
                "X-Title": "ModaLex AI",
              },
              body: JSON.stringify({
                model,
                messages,
                temperature: 0.2,
                max_tokens: 1200,
                stream: true,
              }),
            });
          } catch (error) {
            clearTimeout(timer);
            console.error("Fallo al contactar OpenRouter:", model, error?.name);
            continue;
          }

          if (!upstream.ok || !upstream.body) {
            const detail = await upstream.text().catch(() => "");
            clearTimeout(timer);
            console.error(
              "OpenRouter respondió con error:",
              model,
              upstream.status,
              detail.slice(0, 400),
            );
            if (upstream.status === 401 || upstream.status === 403) {
              authFailed = true;
            }
            continue;
          }

          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let gotText = false;

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;

              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() ?? "";

              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:")) continue;

                const data = trimmed.slice(5).trim();
                if (!data || data === "[DONE]") continue;

                let event;
                try {
                  event = JSON.parse(data);
                } catch {
                  continue;
                }

                if (event?.error) {
                  console.error(
                    "Error del modelo en streaming:",
                    model,
                    JSON.stringify(event.error).slice(0, 300),
                  );
                  continue;
                }

                const delta = event?.choices?.[0]?.delta?.content;
                if (typeof delta === "string" && delta.length > 0) {
                  gotText = true;
                  send({ type: "delta", text: delta });
                }
              }
            }
          } catch (error) {
            console.error("Se cortó el streaming:", model, error?.name);
          } finally {
            clearTimeout(timer);
            try {
              await reader.cancel();
            } catch {
              // El flujo ya estaba cerrado.
            }
          }

          if (gotText) {
            answered = true;
            break;
          }

          console.error("Modelo sin contenido, se prueba el siguiente:", model);
        }

        if (!answered) {
          send({
            type: "error",
            message: authFailed
              ? "La clave de OpenRouter expiró o no es válida. Actualiza la variable OPENROUTER_API_KEY en Vercel y vuelve a desplegar."
              : "Ningún modelo gratuito respondió en este momento. Espera un minuto y vuelve a intentar.",
          });
        }
      } catch (error) {
        console.error("Error inesperado en el streaming:", error);
        send({
          type: "error",
          message: "No se pudo contactar al modelo. Intenta de nuevo en un momento.",
        });
      }

      send({ type: "done" });
      finish();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    },
  });
}
