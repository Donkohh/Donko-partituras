#!/usr/bin/env node
/**
 * Prueba de RLS con la anon key (SIN service_role).
 *
 * Comprueba que un visitante sin sesión NO puede insertar, actualizar ni borrar
 * en las tablas públicas ni subir archivos al bucket. También avisa si el bucket
 * permite listar objetos (lectura pública de nombres de archivo).
 *
 * Seguridad de este script:
 * - Solo usa la anon key. Aborta si el JWT corresponde a service_role.
 * - Los INSERT usan un payload inválido (campo obligatorio en null): si RLS
 *   fallara, la BD rechaza la fila por NOT NULL, así que nunca se crea basura.
 * - UPDATE/DELETE apuntan a un UUID aleatorio inexistente: si RLS fallara,
 *   no afectan a ninguna fila real.
 * - La subida de prueba usa un nombre aleatorio y se borra al instante si
 *   llegara a crearse.
 * - No hace fuerza bruta, ni login, ni peticiones repetidas: son ~12 llamadas.
 *
 * Uso:
 *   npm run probar:rls
 *
 * Probar además con un usuario autenticado NO admin (opcional):
 *   PowerShell:  $env:RLS_TEST_USER_TOKEN="<jwt>"; npm run probar:rls
 *   bash:        RLS_TEST_USER_TOKEN="<jwt>" npm run probar:rls
 *
 * El token NO debe ser de un admin (si lo es, las escrituras funcionarán y el
 * resultado se marcará como fallo, porque este script verifica lo contrario).
 */
import { readFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------

function cargarEnv() {
  const env = {};
  for (const archivo of ['.env', '.env.local']) {
    if (!existsSync(archivo)) continue;
    for (const linea of readFileSync(archivo, 'utf8').split(/\r?\n/)) {
      const limpia = linea.trim();
      if (!limpia || limpia.startsWith('#')) continue;
      const idx = limpia.indexOf('=');
      if (idx === -1) continue;
      const clave = limpia.slice(0, idx).trim();
      let valor = limpia.slice(idx + 1).trim();
      if (
        (valor.startsWith('"') && valor.endsWith('"')) ||
        (valor.startsWith("'") && valor.endsWith("'"))
      ) {
        valor = valor.slice(1, -1);
      }
      env[clave] = valor;
    }
  }
  return env;
}

const env = { ...cargarEnv(), ...process.env };
const SUPABASE_URL = (env.PUBLIC_SUPABASE_URL || env.SUPABASE_URL || '').replace(/\/+$/, '');
const ANON_KEY = env.PUBLIC_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || '';
const TOKEN_USUARIO = env.RLS_TEST_USER_TOKEN || '';

if (!SUPABASE_URL || !ANON_KEY) {
  console.error(
    'Faltan PUBLIC_SUPABASE_URL y/o PUBLIC_SUPABASE_ANON_KEY en .env (o en el entorno).'
  );
  process.exit(2);
}

function rolDelJwt(jwt) {
  try {
    const payload = jwt.split('.')[1];
    if (!payload) return null;
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).role || null;
  } catch {
    return null;
  }
}

const rolAnon = rolDelJwt(ANON_KEY);
if (rolAnon === 'service_role') {
  console.error(
    'ABORTADO: la clave configurada es service_role. Este script solo acepta la anon key.'
  );
  process.exit(2);
}
if (rolAnon && rolAnon !== 'anon') {
  console.warn(`Aviso: el JWT no parece ser anon (rol: ${rolAnon}). Continuando de todos modos.`);
}

// Preflight: si el proyecto no resuelve (pausado/eliminado), avisar claramente.
try {
  await fetch(`${SUPABASE_URL}/rest/v1/`, {
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` },
  });
} catch (error) {
  const codigo = error.cause?.code || error.code || '';
  console.error(
    `No se pudo conectar con ${SUPABASE_URL} (${codigo || error.message}).`
  );
  if (codigo === 'ENOTFOUND') {
    console.error(
      'El dominio no existe en DNS. Lo más probable es que el proyecto Supabase esté ' +
        'pausado o eliminado. Reactívalo en el dashboard de Supabase y vuelve a intentarlo.'
    );
  }
  process.exit(2);
}

// ---------------------------------------------------------------
// Utilidades HTTP
// ---------------------------------------------------------------

const resultados = [];

function registrar(nombre, ok, detalle, estado) {
  resultados.push({ nombre, ok, detalle, estado });
}

function protegidoPorRls(res) {
  if (res.status === 401 || res.status === 403) {
    return { ok: true, detalle: `rechazado (${res.status})` };
  }
  if (res.status >= 200 && res.status < 300) {
    return { ok: false, detalle: `¡ACEPTADO! (${res.status}) — RLS no bloquea esta operación` };
  }
  const codigo = res.json?.code ? ` código ${res.json.code}` : '';
  return {
    ok: false,
    detalle: `estado ${res.status}${codigo} — RLS no bloqueó antes de la validación`,
  };
}

async function pedir(metodo, ruta, { token, body, headers = {} } = {}) {
  const usaJson = body !== undefined && typeof body !== 'string';
  const cabeceras = {
    apikey: ANON_KEY,
    Authorization: `Bearer ${token || ANON_KEY}`,
    ...(usaJson ? { 'Content-Type': 'application/json' } : {}),
    ...headers,
  };
  const res = await fetch(`${SUPABASE_URL}${ruta}`, {
    method: metodo,
    headers: cabeceras,
    body: usaJson ? JSON.stringify(body) : body,
    redirect: 'manual',
  });
  let texto = '';
  try {
    texto = await res.text();
  } catch {
    /* sin cuerpo */
  }
  let json = null;
  try {
    json = texto ? JSON.parse(texto) : null;
  } catch {
    /* respuesta no JSON */
  }
  return { status: res.status, ok: res.ok, texto, json };
}

// ---------------------------------------------------------------
// Casos de prueba en tablas
// ---------------------------------------------------------------

const UUID_CENTINELA = randomUUID();

const casosTablas = [
  {
    nombre: 'INSERT anónimo en partituras',
    metodo: 'POST',
    ruta: '/rest/v1/partituras',
    body: { nombre: null }, // NOT NULL: si RLS falla, no se crea nada
  },
  {
    nombre: 'UPDATE anónimo en partituras',
    metodo: 'PATCH',
    ruta: `/rest/v1/partituras?id=eq.${UUID_CENTINELA}`,
    body: { nombre: 'rls-test' }, // id inexistente: no toca filas reales
  },
  {
    nombre: 'DELETE anónimo en partituras',
    metodo: 'DELETE',
    ruta: `/rest/v1/partituras?id=eq.${UUID_CENTINELA}`,
  },
  {
    nombre: 'INSERT anónimo en carpetas',
    metodo: 'POST',
    ruta: '/rest/v1/carpetas',
    body: { nombre: null },
  },
  {
    nombre: 'UPDATE anónimo en carpetas',
    metodo: 'PATCH',
    ruta: `/rest/v1/carpetas?id=eq.${UUID_CENTINELA}`,
    body: { nombre: 'rls-test' },
  },
  {
    nombre: 'DELETE anónimo en carpetas',
    metodo: 'DELETE',
    ruta: `/rest/v1/carpetas?id=eq.${UUID_CENTINELA}`,
  },
  {
    nombre: 'INSERT anónimo en partitura_carpeta',
    metodo: 'POST',
    ruta: '/rest/v1/partitura_carpeta',
    body: {}, // partitura_id/carpeta_id NOT NULL
  },
  {
    nombre: 'DELETE anónimo en partitura_carpeta',
    metodo: 'DELETE',
    ruta: `/rest/v1/partitura_carpeta?partitura_id=eq.${UUID_CENTINELA}`,
  },
];

async function probarTablas(token, etiqueta) {
  for (const caso of casosTablas) {
    const nombre = etiqueta ? `${caso.nombre} [${etiqueta}]` : caso.nombre;
    try {
      const res = await pedir(caso.metodo, caso.ruta, { token, body: caso.body });
      const veredicto = protegidoPorRls(res);
      registrar(nombre, veredicto.ok, veredicto.detalle, res.status);
    } catch (error) {
      registrar(nombre, false, `error de red: ${error.message}`);
    }
  }
}

// ---------------------------------------------------------------
// Casos de prueba en Storage
// ---------------------------------------------------------------

async function probarStorageSubida() {
  const archivo = `${randomUUID()}.pdf`;
  const ruta = `/storage/v1/object/partituras/${archivo}`;
  try {
    const res = await pedir('POST', ruta, {
      body: '%PDF-', // contenido mínimo, nunca un PDF válido
      headers: { 'Content-Type': 'application/pdf', 'x-upsert': 'false' },
    });
    if (res.status === 401 || res.status === 403) {
      registrar('SUBIDA anónima al bucket partituras', true, `rechazada (${res.status})`, res.status);
      return;
    }
    if (res.status >= 200 && res.status < 300) {
      // RLS no bloqueó: limpiar el objeto de prueba inmediatamente.
      await pedir('DELETE', '/storage/v1/object/partituras', {
        body: { prefixes: [archivo] },
      });
      registrar(
        'SUBIDA anónima al bucket partituras',
        false,
        `¡ACEPTADA! (${res.status}) — se intentó borrar el objeto de prueba`,
        res.status
      );
      return;
    }
    registrar(
      'SUBIDA anónima al bucket partituras',
      false,
      `estado ${res.status} — no se pudo confirmar el bloqueo por RLS`,
      res.status
    );
  } catch (error) {
    registrar('SUBIDA anónima al bucket partituras', false, `error de red: ${error.message}`);
  }
}

async function probarStorageBorrado() {
  const archivo = `${randomUUID()}.pdf`;
  try {
    const res = await pedir('DELETE', '/storage/v1/object/partituras', {
      body: { prefixes: [archivo] },
    });
    // La API de Storage puede devolver 200 con lista vacía cuando RLS filtra
    // el borrado. Por eso este caso es informativo: no se marca como fallo.
    if (res.status === 401 || res.status === 403) {
      registrar('BORRADO anónimo en el bucket', true, `rechazado (${res.status})`, res.status);
    } else if (res.status >= 200 && res.status < 300) {
      registrar(
        'BORRADO anónimo en el bucket',
        true,
        `informativo (${res.status}); no se borró ningún objeto real`,
        res.status
      );
    } else {
      registrar('BORRADO anónimo en el bucket', false, `estado ${res.status}`, res.status);
    }
  } catch (error) {
    registrar('BORRADO anónimo en el bucket', false, `error de red: ${error.message}`);
  }
}

async function probarListadoPublico() {
  // La política SELECT de schema.sql es `using (bucket_id = 'partituras')`,
  // lo que probablemente permite listar nombres de archivos con la anon key.
  try {
    const res = await pedir('POST', '/storage/v1/object/list/partituras', {
      body: { prefix: '', limit: 1, offset: 0, sortBy: { column: 'name', order: 'asc' } },
    });
    if (res.status >= 200 && res.status < 300 && Array.isArray(res.json) && res.json.length > 0) {
      registrar(
        'LISTADO público del bucket (revisar)',
        true,
        `AVISO: la anon key puede listar archivos (${res.json.length} visible/s). Revisar política SELECT de storage.objects.`,
        res.status
      );
    } else if (res.status === 401 || res.status === 403) {
      registrar('LISTADO público del bucket', true, `bloqueado (${res.status})`, res.status);
    } else {
      registrar('LISTADO público del bucket', true, `sin objetos o estado ${res.status}`, res.status);
    }
  } catch (error) {
    registrar('LISTADO público del bucket', false, `error de red: ${error.message}`);
  }
}

// ---------------------------------------------------------------
// Ejecución
// ---------------------------------------------------------------

console.log(`Proyecto: ${SUPABASE_URL}`);
console.log(`Rol de la clave: ${rolAnon || 'desconocido'}\n`);

await probarTablas(undefined, 'anónimo');
await probarStorageSubida();
await probarStorageBorrado();
await probarListadoPublico();

if (TOKEN_USUARIO) {
  const rolToken = rolDelJwt(TOKEN_USUARIO);
  console.log(
    `\nProbando con usuario autenticado (rol del token: ${rolToken || 'desconocido'}). ` +
      'Debe ser NO admin; si es admin, las escrituras funcionarán y se marcarán como fallo.\n'
  );
  await probarTablas(TOKEN_USUARIO, 'usuario');
}

// ---------------------------------------------------------------
// Resumen
// ---------------------------------------------------------------

let fallos = 0;
for (const r of resultados) {
  const marca = r.ok ? 'OK  ' : 'FALLO';
  if (!r.ok) fallos += 1;
  console.log(`[${marca}] ${r.nombre} — ${r.detalle}`);
}

console.log('');
if (fallos === 0) {
  console.log(`Todo correcto: ${resultados.length} comprobaciones.`);
  process.exit(0);
}

console.log(`${fallos} de ${resultados.length} comprobaciones requieren atención.`);
process.exit(1);
