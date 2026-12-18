/**
 * Tipo de precio por usuario: MrComanda maneja tres listas de precios en la
 * tabla ARTICULO. Cada usuario tiene un `tipoPrecio` (1, 2 o 3) que define qué
 * lista ve en el carrito y con cuál se guardan sus pedidos.
 *
 * Las columnas de cada lista se pueden configurar por entorno
 * (PRECIO_COLUMNA_1, PRECIO_COLUMNA_2, PRECIO_COLUMNA_3) por si en la base
 * tienen otro nombre.
 */

const TIPOS_PRECIO = [1, 2, 3];
const TIPO_PRECIO_DEFAULT = 1;

const DEFAULT_COLUMNS = {
  1: "PRECIO",
  2: "PRECIO2",
  3: "PRECIO3",
};

// Only plain SQL identifiers: the column name is interpolated into the query.
const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function columnFor(tipo) {
  const fromEnv = (process.env[`PRECIO_COLUMNA_${tipo}`] || "").trim();
  if (fromEnv && SQL_IDENTIFIER.test(fromEnv)) return fromEnv;
  if (fromEnv) {
    console.warn(
      `[tipoPrecio] PRECIO_COLUMNA_${tipo}="${fromEnv}" no es un nombre de columna válido; se usa ${DEFAULT_COLUMNS[tipo]}`
    );
  }
  return DEFAULT_COLUMNS[tipo];
}

/** Returns 1, 2 or 3, or null when the value is not a valid tipo de precio. */
function parseTipoPrecio(value) {
  const n = Number(value);
  return TIPOS_PRECIO.includes(n) ? n : null;
}

/** Like parseTipoPrecio, but falls back to the default (1) for missing/invalid values. */
function tipoPrecioOrDefault(value) {
  return parseTipoPrecio(value) ?? TIPO_PRECIO_DEFAULT;
}

/** SQL column of ARTICULO holding the price for the given tipo de precio. */
function precioColumn(tipoPrecio) {
  return columnFor(tipoPrecioOrDefault(tipoPrecio));
}

module.exports = {
  TIPOS_PRECIO,
  TIPO_PRECIO_DEFAULT,
  parseTipoPrecio,
  tipoPrecioOrDefault,
  precioColumn,
};
