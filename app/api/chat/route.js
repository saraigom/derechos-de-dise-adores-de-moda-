import { SYSTEM_PROMPT } from "../../../lib/prompt";
import { retrieve } from "../../../lib/retrieve";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";

// Proveedores de respaldo opcionales (todos con formato compatible con OpenAI).
// Solo se usan si existe su variable de entorno; si no, la app funciona igual
// que antes únicamente con OpenRouter.
const GOOGLE_URL =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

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

// Cada consulta gasta una unidad del cupo diario gratuito por cada modelo que se
// intenta. Mantener la cadena corta y recordar el último modelo que funcionó
// hace que lo normal sea gastar solo una unidad por pregunta.
const MAX_ATTEMPTS = 3;
const MAX_QUESTION_LENGTH = 2000;
const CATALOG_TTL_MS = 60 * 60 * 1000;
const QUOTA_TTL_MS = 60 * 1000;
// Un modelo gratuito puede quedarse "pensando" sin enviar nada: se corta el
// intento para pasar al siguiente antes de que Vercel mate la función. Una vez
// que el texto empieza a llegar, el reloj se reinicia con cada fragmento para
// no cortar una respuesta a medias.
const ATTEMPT_TIMEOUT_MS = 20000;
const STALL_TIMEOUT_MS = 12000;
const TOTAL_BUDGET_MS = 50000;

// Caché del catálogo de modelos gratuitos. Vive en el módulo, así que se
// reutiliza entre peticiones mientras la función siga "caliente" en Vercel.
let catalogCache = { at: 0, ids: [] };

// Último modelo que respondió bien: se intenta primero para no gastar cupo
// probando modelos caídos.
let lastGoodModel = "";

// Modelos que acaban de fallar (sin texto, saturados o inexistentes). Se evitan
// durante una hora para no volver a gastar cupo en ellos.
const failedUntil = new Map();
const FAIL_TTL_MS = 60 * 60 * 1000;

// Cupo gratuito diario que informa OpenRouter.
let quotaCache = { at: 0, quota: null };

async function liveFreeModels() {
  if (Date.now() - catalogCache.at < CATALOG_TTL_MS) {
    return catalogCache.ids;
  }

  try {
    const response = await fetch(OPENROUTER_MODELS_URL, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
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
        (a, b) => (b?.context_length || 0) - (a?.context_length || 0),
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

async function freeQuota(apiKey) {
  if (Date.now() - quotaCache.at < QUOTA_TTL_MS && quotaCache.quota) {
    return quotaCache.quota;
  }

  try {
    const response = await fetch(OPENROUTER_KEY_URL, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) return quotaCache.quota;

    const data = (await response.json())?.data || {};
    const daily = data.free_model_daily_requests;

    const quota = {
      remaining:
        typeof daily?.remaining === "number" ? daily.remaining : null,
      limit: typeof daily?.limit === "number" ? daily.limit : null,
      used: typeof daily?.used === "number" ? daily.used : null,
      expiresAt: data.expires_at || null,
    };

    // Solo se guarda si trae información útil.
    if (quota.remaining !== null || quota.limit !== null) {
      quotaCache = { at: Date.now(), quota };
    }

    return quota;
  } catch {
    return quotaCache.quota;
  }
}

async function modelChain() {
  const preferred = (process.env.OPENROUTER_MODEL || "").trim();
  const live = await liveFreeModels();
  const now = Date.now();

  // Si el catálogo respondió, se ignora un modelo configurado que ya no exista
  // (por ejemplo, uno gratuito que OpenRouter retiró).
  const preferredIsUsable =
    preferred.length > 0 && (live.length === 0 || live.includes(preferred));

  const chain = [
    lastGoodModel,
    preferredIsUsable ? preferred : "",
    ...PREFERRED_FREE_MODELS,
    ...live,
  ]
    .filter((model) => typeof model === "string" && model.length > 0)
    .filter((model) => (failedUntil.get(model) || 0) < now);

  const unique = [...new Set(chain)];

  // Si todo falló hace poco, se ignora la lista de descartados para no quedarse
  // sin ningún modelo que intentar.
  if (unique.length === 0) {
    return [
      ...new Set([lastGoodModel, ...PREFERRED_FREE_MODELS, ...live]),
    ]
      .filter((model) => typeof model === "string" && model.length > 0)
      .slice(0, MAX_ATTEMPTS);
  }

  return unique.slice(0, MAX_ATTEMPTS);
}

// Hora (en Colombia) a la que se renueva el cupo diario: 00:00 UTC.
function quotaResetLabel() {
  const now = new Date();
  const reset = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );

  try {
    return reset.toLocaleString("es-CO", {
      timeZone: "America/Bogota",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
  } catch {
    return "7:00 p. m.";
  }
}

function quotaMessage(quota) {
  const limit =
    typeof quota?.limit === "number" ? quota.limit : 50;
  return `Se agotó el cupo gratuito de hoy (${limit} consultas diarias). Se renueva a las ${quotaResetLabel()}, hora de Colombia.`;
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

  const googleKey = (
    process.env.GOOGLE_API_KEY ||
    process.env.GEMINI_API_KEY ||
    ""
  ).trim();
  const groqKey = (process.env.GROQ_API_KEY || "").trim();

  const providers = [
    {
      name: "OpenRouter",
      url: OPENROUTER_URL,
      key: apiKey,
      headers: {
        "HTTP-Referer":
          process.env.NEXT_PUBLIC_SITE_URL ||
          "https://derechos-de-dise-adores-de-moda-eml.vercel.app",
        "X-Title": "ModaLex AI",
      },
      models: await modelChain(),
    },
  ];

  if (googleKey) {
    providers.push({
      name: "Google",
      url: GOOGLE_URL,
      key: googleKey,
      headers: {},
      models: [(process.env.GOOGLE_MODEL || "gemini-2.5-flash").trim()],
    });
  }

  if (groqKey) {
    providers.push({
      name: "Groq",
      url: GROQ_URL,
      key: groqKey,
      headers: {},
      models: [
        (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim(),
      ],
    });
  }

  const quota = await freeQuota(apiKey);
  const quotaRemaining =
    typeof quota?.remaining === "number" ? quota.remaining : null;
  const quotaExhausted = quotaRemaining !== null && quotaRemaining <= 0;

  const usableProviders = quotaExhausted
    ? providers.filter((provider) => provider.name !== "OpenRouter")
    : providers;

  if (usableProviders.length === 0) {
    return Response.json({ error: quotaMessage(quota) }, { status: 429 });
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
      let rateLimited = false;
      const startedAt = Date.now();

      const attemptModel = async ({ provider, model }) => {
        const remainingBudget = TOTAL_BUDGET_MS - (Date.now() - startedAt);
        const firstByteTimeout = Math.min(
          ATTEMPT_TIMEOUT_MS,
          Math.max(5000, remainingBudget),
        );

        const controller = new AbortController();
        let timer;

        // Reinicia la cuenta: sirve para cortar si el modelo se queda mudo,
        // tanto antes del primer fragmento como a mitad de la respuesta.
        const arm = (ms) => {
          clearTimeout(timer);
          timer = setTimeout(() => controller.abort(), Math.max(1000, ms));
        };

        arm(firstByteTimeout);

        let upstream;

        try {
          upstream = await fetch(provider.url, {
            method: "POST",
            signal: controller.signal,
            headers: {
              Authorization: `Bearer ${provider.key}`,
              "Content-Type": "application/json",
              ...provider.headers,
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
          return { ok: false, status: 0, detail: error?.name || "red" };
        }

        if (!upstream.ok || !upstream.body) {
          const detail = await upstream.text().catch(() => "");
          clearTimeout(timer);
          console.error(
            "Proveedor respondió con error:",
            provider.name,
            model,
            upstream.status,
            detail.slice(0, 300),
          );
          return {
            ok: false,
            status: upstream.status,
            detail: detail.slice(0, 200),
            resetAt: upstream.headers.get("x-ratelimit-reset"),
          };
        }

        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let gotText = false;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            // Mientras el modelo siga enviando texto, se le da más tiempo.
            arm(
              Math.min(
                STALL_TIMEOUT_MS,
                TOTAL_BUDGET_MS - (Date.now() - startedAt),
              ),
            );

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

        return { ok: gotText, status: 200, detail: gotText ? "" : "sin texto" };
      };

      try {
        for (const provider of usableProviders) {
          if (answered) break;

          for (const model of provider.models) {
            if (Date.now() - startedAt > TOTAL_BUDGET_MS) break;

            const result = await attemptModel({ provider, model });

            if (result.ok) {
              answered = true;
              if (provider.name === "OpenRouter") {
                lastGoodModel = model;
                failedUntil.delete(model);
              }
              break;
            }

            if (
              result.status === 401 ||
              result.status === 403 ||
              result.status === 402
            ) {
              if (provider.name === "OpenRouter") authFailed = true;
            }

            if (result.status === 429) {
              rateLimited = true;
            }

            if (provider.name === "OpenRouter") {
              failedUntil.set(model, Date.now() + FAIL_TTL_MS);
              console.error(
                "Modelo descartado por una hora:",
                model,
                result.status,
                result.detail,
              );
            }
          }
        }

        if (!answered) {
          if (authFailed) {
            send({
              type: "error",
              message:
                "La clave de OpenRouter expiró o no es válida. Actualiza la variable OPENROUTER_API_KEY en Vercel y vuelve a desplegar.",
            });
          } else if (rateLimited) {
            send({
              type: "error",
              message:
                quotaRemaining !== null && quotaRemaining <= 0
                  ? quotaMessage(quota)
                  : "Los modelos gratuitos están saturados en este momento. Intenta de nuevo en unos minutos.",
            });
          } else {
            send({
              type: "error",
              message:
                "Ningún modelo gratuito respondió en este momento. Intenta de nuevo en unos minutos.",
            });
          }
        }
      } catch (error) {
        console.error("Error inesperado en el streaming:", error);
        send({
          type: "error",
          message:
            "No se pudo contactar al modelo. Intenta de nuevo en un momento.",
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
