/**
 * AI-powered invoice parser. Sends the PDF to Anthropic's Claude and asks for
 * a JSON response constrained by structured outputs (`output_config.format`)
 * to the same schema produced by the custom AFIP parser
 * (`utils/invoiceParser.js`), so the rest of the wizard (edit, match, save)
 * keeps working unchanged.
 *
 * Structured outputs replace the previous forced `tool_choice`, which newer
 * models (Claude Sonnet 5.5, Opus 5.5) reject with a 400.
 *
 * Env vars: ANTHROPIC_API_KEY (required), ANTHROPIC_MODEL (optional),
 * ANTHROPIC_EFFORT (optional: low | medium | high; default "low").
 *
 * The schema mirrors `parseInvoiceText`'s output:
 *   { comprobante, emisor, receptor, items[], totales, cae }
 *
 * Numeric fields are returned as strings in Argentinian format ("1.234,56")
 * because `matchHelpers.js` on the frontend already normalizes them with
 * `parseArgNumber`.
 */

const Anthropic = require("@anthropic-ai/sdk");

const DEFAULT_MODEL = "claude-sonnet-5-5";
// Thinking tokens count toward max_tokens, so leave headroom for long invoices.
const MAX_TOKENS = 16000;
// Data extraction doesn't need deep reasoning; "low" keeps cost and latency down.
const DEFAULT_EFFORT = "low";
const VALID_EFFORTS = new Set(["low", "medium", "high"]);

class InvoiceAIError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InvoiceAIError";
    this.code = code;
  }
}

const invoiceToolSchema = {
  type: "object",
  properties: {
    comprobante: {
      type: "object",
      properties: {
        tipo: {
          type: "string",
          description:
            "Tipo de factura: 'A', 'B' o 'C'. Si no se puede determinar, devolver string vacío.",
        },
        codigo: {
          type: "string",
          description:
            "Código numérico del comprobante AFIP (ej. '001', '006'). Vacío si no aplica.",
        },
        puntoVenta: {
          type: "string",
          description:
            "Punto de venta de 5 dígitos con ceros a la izquierda (ej. '00001'). Vacío si no aplica.",
        },
        numero: {
          type: "string",
          description:
            "Número de comprobante de 8 dígitos con ceros a la izquierda (ej. '00003726'). Vacío si no aplica.",
        },
        fechaEmision: {
          type: "string",
          description:
            "Fecha de emisión en formato dd/mm/yyyy. Vacío si no se encuentra.",
        },
      },
      required: [
        "tipo",
        "codigo",
        "puntoVenta",
        "numero",
        "fechaEmision",
      ],
    },
    emisor: {
      type: "object",
      properties: {
        razonSocial: { type: "string" },
        cuit: {
          type: "string",
          description:
            "CUIT del emisor, exactamente 11 dígitos sin guiones. Vacío si no aplica.",
        },
        domicilio: { type: "string" },
        condicionIva: {
          type: "string",
          description:
            "Condición frente al IVA (ej. 'IVA Responsable Inscripto', 'Monotributo', 'Consumidor Final').",
        },
        ingresosBrutos: { type: "string" },
        inicioActividades: {
          type: "string",
          description:
            "Fecha de inicio de actividades en formato dd/mm/yyyy. Vacío si no aplica.",
        },
      },
      required: [
        "razonSocial",
        "cuit",
        "domicilio",
        "condicionIva",
        "ingresosBrutos",
        "inicioActividades",
      ],
    },
    receptor: {
      type: "object",
      properties: {
        razonSocial: { type: "string" },
        cuit: {
          type: "string",
          description:
            "CUIT del receptor, exactamente 11 dígitos sin guiones. Vacío si no aplica.",
        },
        domicilio: { type: "string" },
        condicionIva: { type: "string" },
        condicionVenta: {
          type: "string",
          description:
            "Condición de venta (ej. 'Contado', 'Cuenta Corriente', 'Tarjeta de Crédito').",
        },
      },
      required: [
        "razonSocial",
        "cuit",
        "domicilio",
        "condicionIva",
        "condicionVenta",
      ],
    },
    items: {
      type: "array",
      description:
        "Líneas/ítems de la factura. Una entrada por cada producto o servicio facturado.",
      items: {
        type: "object",
        properties: {
          producto: {
            type: "string",
            description: "Descripción del producto o servicio.",
          },
          cantidad: {
            type: "string",
            description:
              "Cantidad en formato argentino (ej. '1,00', '12,50'). Vacío si no aplica.",
          },
          unidadMedida: {
            type: "string",
            description:
              "Unidad de medida (ej. 'unidades', 'kg', 'litros'). Vacío si no aplica.",
          },
          precioUnitario: {
            type: "string",
            description:
              "Precio unitario en formato argentino con coma decimal (ej. '1.234,56'). Sin símbolo $.",
          },
          bonificacion: {
            type: "string",
            description:
              "Porcentaje de bonificación si existe (ej. '10,00'). Vacío si no aplica.",
          },
          subtotal: {
            type: "string",
            description:
              "Subtotal sin IVA del ítem en formato argentino. Vacío si no aplica.",
          },
          alicuotaIva: {
            type: "string",
            description:
              "Alícuota de IVA con símbolo de porcentaje (ej. '21%', '10.5%', '0%'). Vacío si no aplica.",
          },
          subtotalConIva: {
            type: "string",
            description:
              "Subtotal con IVA incluido en formato argentino. Vacío si no aplica.",
          },
        },
        required: [
          "producto",
          "cantidad",
          "unidadMedida",
          "precioUnitario",
          "bonificacion",
          "subtotal",
          "alicuotaIva",
          "subtotalConIva",
        ],
      },
    },
    totales: {
      type: "object",
      properties: {
        netoGravado: { type: "string" },
        iva27: { type: "string" },
        iva21: { type: "string" },
        iva105: {
          type: "string",
          description: "Monto de IVA al 10,5% en formato argentino.",
        },
        iva5: { type: "string" },
        iva25: {
          type: "string",
          description: "Monto de IVA al 2,5% en formato argentino.",
        },
        iva0: { type: "string" },
        otrosTributos: { type: "string" },
        total: { type: "string" },
      },
      required: [
        "netoGravado",
        "iva27",
        "iva21",
        "iva105",
        "iva5",
        "iva25",
        "iva0",
        "otrosTributos",
        "total",
      ],
    },
    cae: {
      type: "object",
      properties: {
        numero: {
          type: "string",
          description:
            "Número de CAE de 14 dígitos. Vacío si la factura no es electrónica AFIP.",
        },
        fechaVencimiento: {
          type: "string",
          description:
            "Fecha de vencimiento del CAE en formato dd/mm/yyyy. Vacío si no aplica.",
        },
      },
      required: ["numero", "fechaVencimiento"],
    },
  },
  required: ["comprobante", "emisor", "receptor", "items", "totales", "cae"],
};

/**
 * Structured outputs require `additionalProperties: false` on every object.
 * Returns a deep copy of the schema with it added, so the schema above stays
 * readable.
 */
function withClosedObjects(schema) {
  if (Array.isArray(schema)) return schema.map(withClosedObjects);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    out[key] = withClosedObjects(value);
  }
  if (out.type === "object") out.additionalProperties = false;
  return out;
}

const invoiceOutputSchema = withClosedObjects(invoiceToolSchema);

const SYSTEM_PROMPT = `Sos un asistente experto en facturas argentinas. Recibís el PDF de una factura (puede tener cualquier formato, no necesariamente AFIP/ARCA) y tu tarea es extraer los datos relevantes y devolverlos como un objeto JSON con la estructura indicada.

Reglas de extracción:
- Formato de fechas: siempre dd/mm/yyyy.
- Formato de números: argentino, con punto como separador de miles y coma decimal (ej. "1.234,56"). NO incluyas el símbolo "$".
- CUITs: solo 11 dígitos, sin guiones ni espacios.
- Punto de venta: 5 dígitos con ceros a la izquierda. Número de comprobante: 8 dígitos con ceros a la izquierda.
- Si un dato no aparece o no podés extraerlo con confianza, devolvé string vacío "". Nunca inventes valores.
- En los ítems, separá correctamente la cantidad del nombre del producto. Si la unidad de medida no es clara, usá "unidades".
- El array items debe contener una entrada por cada línea de producto/servicio facturado.
- Devolvé los totales tal cual figuran en la factura, sin recalcular.`;

let _client = null;
function getClient(apiKey) {
  if (!_client) _client = new Anthropic({ apiKey });
  return _client;
}

/**
 * Parse an invoice PDF using Claude.
 * @param {Buffer} pdfBuffer Raw PDF bytes (from `multer` memory storage).
 * @returns {Promise<object>} Same schema as `parseInvoiceText`.
 * @throws {InvoiceAIError} With codes: MISSING_API_KEY, AI_REQUEST_FAILED,
 *   AI_REFUSAL, AI_TRUNCATED, AI_INVALID_OUTPUT.
 */
async function parseInvoiceWithAI(pdfBuffer) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new InvoiceAIError(
      "MISSING_API_KEY",
      "ANTHROPIC_API_KEY no está configurada"
    );
  }

  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
    throw new InvoiceAIError(
      "AI_REQUEST_FAILED",
      "PDF buffer inválido o vacío"
    );
  }

  const client = getClient(apiKey);
  const model = process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;
  const envEffort = (process.env.ANTHROPIC_EFFORT || "").trim().toLowerCase();
  const effort = VALID_EFFORTS.has(envEffort) ? envEffort : DEFAULT_EFFORT;
  const base64Pdf = pdfBuffer.toString("base64");

  let response;
  try {
    response = await client.messages.create({
      model,
      max_tokens: MAX_TOKENS,
      system: SYSTEM_PROMPT,
      output_config: {
        effort,
        format: { type: "json_schema", schema: invoiceOutputSchema },
      },
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: base64Pdf,
              },
            },
            {
              type: "text",
              text: "Extraé los datos de esta factura.",
            },
          ],
        },
      ],
    });
  } catch (err) {
    throw new InvoiceAIError(
      "AI_REQUEST_FAILED",
      `Error al consultar Claude: ${err?.message || err}`
    );
  }

  if (response?.stop_reason === "refusal") {
    const category = response?.stop_details?.category || "sin categoría";
    throw new InvoiceAIError(
      "AI_REFUSAL",
      `La IA rechazó procesar el documento (${category})`
    );
  }

  if (response?.stop_reason === "max_tokens") {
    throw new InvoiceAIError(
      "AI_TRUNCATED",
      "La respuesta de la IA se cortó por exceder max_tokens"
    );
  }

  const jsonText = (response?.content || [])
    .filter((block) => block?.type === "text")
    .map((block) => block.text)
    .join("");

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new InvoiceAIError(
      "AI_INVALID_OUTPUT",
      `La IA no devolvió un JSON válido: ${err?.message || err}`
    );
  }

  return normalizeInvoicePayload(parsed);
}

/**
 * Defensive fill of every expected field so downstream consumers (frontend
 * forms, match step) never crash on `undefined` even if the model omits keys.
 */
function normalizeInvoicePayload(input) {
  const safeString = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
  const obj = input || {};
  const c = obj.comprobante || {};
  const e = obj.emisor || {};
  const r = obj.receptor || {};
  const t = obj.totales || {};
  const cae = obj.cae || {};
  const items = Array.isArray(obj.items) ? obj.items : [];

  return {
    comprobante: {
      tipo: safeString(c.tipo),
      codigo: safeString(c.codigo),
      puntoVenta: safeString(c.puntoVenta),
      numero: safeString(c.numero),
      fechaEmision: safeString(c.fechaEmision),
    },
    emisor: {
      razonSocial: safeString(e.razonSocial),
      cuit: safeString(e.cuit),
      domicilio: safeString(e.domicilio),
      condicionIva: safeString(e.condicionIva),
      ingresosBrutos: safeString(e.ingresosBrutos),
      inicioActividades: safeString(e.inicioActividades),
    },
    receptor: {
      razonSocial: safeString(r.razonSocial),
      cuit: safeString(r.cuit),
      domicilio: safeString(r.domicilio),
      condicionIva: safeString(r.condicionIva),
      condicionVenta: safeString(r.condicionVenta),
    },
    items: items.map((it) => ({
      producto: safeString(it?.producto),
      cantidad: safeString(it?.cantidad),
      unidadMedida: safeString(it?.unidadMedida),
      precioUnitario: safeString(it?.precioUnitario),
      bonificacion: safeString(it?.bonificacion),
      subtotal: safeString(it?.subtotal),
      alicuotaIva: safeString(it?.alicuotaIva),
      subtotalConIva: safeString(it?.subtotalConIva),
    })),
    totales: {
      netoGravado: safeString(t.netoGravado),
      iva27: safeString(t.iva27),
      iva21: safeString(t.iva21),
      iva105: safeString(t.iva105),
      iva5: safeString(t.iva5),
      iva25: safeString(t.iva25),
      iva0: safeString(t.iva0),
      otrosTributos: safeString(t.otrosTributos),
      total: safeString(t.total),
    },
    cae: {
      numero: safeString(cae.numero),
      fechaVencimiento: safeString(cae.fechaVencimiento),
    },
  };
}

module.exports = {
  parseInvoiceWithAI,
  InvoiceAIError,
};
