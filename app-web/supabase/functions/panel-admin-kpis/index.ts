// Edge Function: panel-admin-kpis
//
// Devuelve los KPIs del panel de administración (solo para el dueño de la
// app, nunca para usuarios normales): crecimiento de usuarios, activación,
// uso reciente y lista de altas recientes.
//
// Seguridad: se verifica el JWT de quien llama con admin.auth.getUser(token)
// (mismo patrón que eliminar-mi-cuenta) y se compara el correo real contra
// una lista fija de correos admin -- nunca se confía en nada que mande el
// cliente. Todo lo que se calcula aquí usa la service role key (bypassa
// RLS), por eso es indispensable este filtro antes de devolver cualquier dato.

import { createClient } from "npm:@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Ajusta/agrega aquí los correos que deben poder ver el panel de admin.
const CORREOS_ADMIN = ["samuelnates@gmail.com"];

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

type UsuarioBasico = {
  id: string;
  email: string | undefined;
  created_at: string;
  last_sign_in_at: string | null;
  proveedor: string | null;
  banned_until: string | null;
};

async function listarTodosLosUsuarios(admin: ReturnType<typeof createClient>): Promise<UsuarioBasico[]> {
  const usuarios: UsuarioBasico[] = [];
  let page = 1;
  const perPage = 1000;
  while (true) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    for (const u of data.users) {
      usuarios.push({
        id: u.id,
        email: u.email,
        created_at: u.created_at,
        last_sign_in_at: u.last_sign_in_at ?? null,
        proveedor: (u.app_metadata as { provider?: string } | undefined)?.provider ?? null,
        banned_until: (u as { banned_until?: string | null }).banned_until ?? null,
      });
    }
    if (data.users.length < perPage) break;
    page++;
  }
  return usuarios;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) {
    return jsonResponse({ error: "missing_authorization" }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const admin = createClient(supabaseUrl, serviceRoleKey);

  const { data: userData, error: userError } = await admin.auth.getUser(token);
  if (userError || !userData?.user) {
    return jsonResponse({ error: "invalid_session" }, 401);
  }
  const correo = (userData.user.email || "").toLowerCase();
  if (!CORREOS_ADMIN.includes(correo)) {
    return jsonResponse({ error: "forbidden" }, 403);
  }

  try {
    const ahora = Date.now();
    const hace24h = new Date(ahora - 24 * 60 * 60 * 1000).toISOString();
    const hace7d = new Date(ahora - 7 * 24 * 60 * 60 * 1000).toISOString();
    const hace30d = new Date(ahora - 30 * 24 * 60 * 60 * 1000).toISOString();
    const inicioHoy = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();

    const usuarios = await listarTodosLosUsuarios(admin);
    const totalUsuarios = usuarios.length;
    // Reutilizado por cada tarjeta clickeable (parte 192) para armar la
    // lista de correos detrás de un número sin tener que volver a consultar
    // auth.admin.listUsers().
    const emailPorId: Record<string, string | null> = {};
    for (const u of usuarios) emailPorId[u.id] = u.email ?? null;
    const correosDe = (ids: Iterable<string>) => [...ids].map((id) => emailPorId[id] ?? null).filter((c): c is string => c !== null).sort();
    const nuevosHoy = usuarios.filter((u) => u.created_at >= inicioHoy).length;
    const nuevos7d = usuarios.filter((u) => u.created_at >= hace7d).length;
    const nuevos30d = usuarios.filter((u) => u.created_at >= hace30d).length;

    // Serie de registros por día, últimos 30 días -- para la gráfica.
    const registrosPorDia: Record<string, number> = {};
    for (const u of usuarios) {
      if (u.created_at < hace30d) continue;
      const dia = u.created_at.slice(0, 10);
      registrosPorDia[dia] = (registrosPorDia[dia] || 0) + 1;
    }

    // Activación: de todos los usuarios registrados, ¿cuántos alguna vez
    // llegaron a crear al menos una cuenta? (primer paso real dentro de la
    // app, más allá de solo registrarse).
    const { data: cuentasTodas, error: errorCuentas } = await admin
      .from("cuentas")
      .select("user_id");
    if (errorCuentas) throw errorCuentas;
    const usuariosConCuenta = new Set((cuentasTodas || []).map((c) => c.user_id));

    // Cola de aprobaciones pendiente (fotos de tickets sin revisar) --
    // señal de salud/soporte, no de crecimiento.
    const { count: solicitudesPendientes, error: errorSolicitudes } = await admin
      .from("solicitudes_gasto_pendientes")
      .select("id", { count: "exact", head: true })
      .eq("estado", "pendiente");
    if (errorSolicitudes) console.error("panel-admin-kpis: error contando solicitudes pendientes:", errorSolicitudes);

    // Errores/crasheos de la app (registro propio, ver tabla errores_app) --
    // se agrupan por mensaje para ver qué falla más, no una lista plana.
    const { count: errores24h, error: errorErrores24h } = await admin
      .from("errores_app")
      .select("id", { count: "exact", head: true })
      .gte("creado_en", hace24h);
    if (errorErrores24h) console.error("panel-admin-kpis: error contando errores 24h:", errorErrores24h);

    const { data: errores7dDetalle, error: errorErrores7d } = await admin
      .from("errores_app")
      .select("mensaje")
      .gte("creado_en", hace7d);
    if (errorErrores7d) console.error("panel-admin-kpis: error leyendo errores 7d:", errorErrores7d);

    const conteoErrores: Record<string, number> = {};
    for (const e of errores7dDetalle || []) {
      conteoErrores[e.mensaje] = (conteoErrores[e.mensaje] || 0) + 1;
    }
    const erroresTop7d = Object.entries(conteoErrores)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([mensaje, veces]) => ({ mensaje, veces }));

    // Estadísticas de audiencia -- SIEMPRE agregadas/anónimas, nunca por
    // usuario individual. Sirven para decisiones de producto y, si algún día
    // se vende espacio publicitario dentro de la app, como "media kit"
    // (perfil de audiencia) sin exponer ni vender el dato de nadie en lo
    // individual. No incluye género/edad porque la app no los recolecta.
    const hace90d = new Date(ahora - 90 * 24 * 60 * 60 * 1000).toISOString();
    const { data: gastos90d, error: errorGastos90d } = await admin
      .from("gastos")
      .select("categoria, monto")
      .gte("created_at", hace90d);
    if (errorGastos90d) throw errorGastos90d;

    const gastoPorCategoria: Record<string, number> = {};
    for (const g of gastos90d || []) {
      const cat = g.categoria || "Sin categoría";
      gastoPorCategoria[cat] = (gastoPorCategoria[cat] || 0) + Number(g.monto || 0);
    }

    // Ingreso promedio mensual: se suma el ingreso "mensual" declarado por
    // cada usuario (puede tener más de una fuente) y luego se promedia entre
    // los usuarios que sí capturaron al menos un ingreso -- es opcional, así
    // que no todos lo tienen.
    const { data: ingresosTodos, error: errorIngresos } = await admin
      .from("ingresos")
      .select("user_id, monto, periodicidad")
      .eq("periodicidad", "mensual");
    if (errorIngresos) throw errorIngresos;

    const ingresoPorUsuario: Record<string, number> = {};
    for (const i of ingresosTodos || []) {
      ingresoPorUsuario[i.user_id] = (ingresoPorUsuario[i.user_id] || 0) + Number(i.monto || 0);
    }
    const ingresosUsuarios = Object.values(ingresoPorUsuario);
    const ingresoPromedioMensual = ingresosUsuarios.length
      ? ingresosUsuarios.reduce((a, b) => a + b, 0) / ingresosUsuarios.length
      : null;

    // Configuración preferida -- avatar de Freaky (siempre se guardó server-side),
    // e idioma/tema (recién empezaron a guardarse server-side el 2026-08-27; antes
    // solo vivían en localStorage de cada dispositivo, así que usuarios que no
    // hayan vuelto a tocar Configuración desde entonces van a salir en null aquí
    // aunque sí tengan una preferencia real guardada en su teléfono).
    const { data: preferencias, error: errorPreferencias } = await admin
      .from("perfil_financiero")
      .select(
        "user_id, avatar_asesor, idioma_preferido, tema_preferido, origen_registro, " +
          "notif_gastos_frecuencia, notif_saldos_frecuencia, notif_reporte_mes, " +
          "freaky_dias_aviso_tarjeta, " +
          "sin_anuncios, influencer_codigo, ia_gratis_meses",
      );
    if (errorPreferencias) throw errorPreferencias;

    type CampoPreferencia =
      | "avatar_asesor"
      | "idioma_preferido"
      | "tema_preferido"
      | "origen_registro"
      | "notif_gastos_frecuencia"
      | "notif_saldos_frecuencia";

    const contarValores = (campo: CampoPreferencia) => {
      const conteo: Record<string, number> = {};
      for (const p of preferencias || []) {
        const valor = p[campo];
        if (!valor) continue;
        conteo[valor] = (conteo[valor] || 0) + 1;
      }
      return conteo;
    };

    // Campo booleano notif_reporte_mes: null = nunca tocó esa opción (no es
    // lo mismo que "no", así que se cuenta aparte).
    const contarBooleano = (campo: "notif_reporte_mes") => {
      let siCount = 0, noCount = 0, sinDato = 0;
      for (const p of preferencias || []) {
        const valor = p[campo];
        if (valor === true) siCount++;
        else if (valor === false) noCount++;
        else sinDato++;
      }
      return { si: siCount, no: noCount, sinDato };
    };

    const diasAvisoTarjeta = (preferencias || [])
      .map((p) => p.freaky_dias_aviso_tarjeta)
      .filter((v): v is number => v !== null && v !== undefined);
    const diasAvisoTarjetaPromedio = diasAvisoTarjeta.length
      ? diasAvisoTarjeta.reduce((a, b) => a + b, 0) / diasAvisoTarjeta.length
      : null;

    // Uso por sección -- proxy honesto de "qué se usa más" a partir de datos
    // que ya existen (no hay todavía un registro de vistas de pantalla/eventos
    // de navegación). Por cada tabla: cuántos usuarios distintos tienen algo
    // ahí (adopción) y cuántos escribieron algo en los últimos 30 días (uso
    // reciente). Así se ve qué función de la app engancha de verdad.
    const TABLAS_SECCION: { clave: string; tabla: string }[] = [
      { clave: "cuentas", tabla: "cuentas" },
      { clave: "gastos", tabla: "gastos" },
      { clave: "ingresos", tabla: "ingresos" },
      { clave: "deudas", tabla: "deudas" },
      { clave: "bienes", tabla: "bienes" },
      { clave: "acciones", tabla: "acciones" },
    ];
    const usoPorSeccion: Record<string, { usuariosConDatos: number; activos30d: number }> = {};
    // Conteo de filas por usuario en cada tabla -- se reutiliza abajo para el
    // detalle por usuario (cuántas cuentas/gastos/etc. tiene cada quien), sin
    // repetir estas mismas consultas.
    const conteoPorTablaPorUsuario: Record<string, Record<string, number>> = {};
    // Primera fecha por usuario en cada tabla -- para el embudo de
    // activación (registro -> primera cuenta -> primer gasto).
    const primeraFechaPorTablaPorUsuario: Record<string, Record<string, string>> = {};
    // Última fecha de gasto por usuario -- para detectar riesgo de abandono.
    const ultimaFechaGastoPorUsuario: Record<string, string> = {};
    // Uso reciente (proxy de actividad general, no solo de "gastos"):
    // usuarios distintos con al menos un gasto registrado en cada ventana.
    // No hay tabla de sesiones/analytics todavía, así que "registrar un
    // gasto" es la señal de uso real más directa que existe hoy. Se calcula
    // aquí mismo, reutilizando la consulta de la tabla "gastos" de abajo.
    const activos24h = new Set<string>();
    const activos7d = new Set<string>();
    const activos30d = new Set<string>();
    // Días distintos (últimos 30) en que cada usuario registró al menos un
    // gasto -- señal 3 de "usuario activo real" (parte 192): un solo gasto
    // suelto no es lo mismo que capturar con cierta regularidad.
    const diasConGastoPorUsuario30d: Record<string, Set<string>> = {};
    for (const { clave, tabla } of TABLAS_SECCION) {
      const { data: filas, error: errorFilas } = await admin
        .from(tabla)
        .select("user_id, created_at");
      if (errorFilas) {
        console.error(`panel-admin-kpis: error leyendo ${tabla}:`, errorFilas);
        continue;
      }
      const usuariosConDatos = new Set<string>();
      const usuariosActivos30d = new Set<string>();
      const conteoUsuario: Record<string, number> = {};
      const primeraFechaUsuario: Record<string, string> = {};
      for (const f of filas || []) {
        usuariosConDatos.add(f.user_id);
        conteoUsuario[f.user_id] = (conteoUsuario[f.user_id] || 0) + 1;
        if (f.created_at && (!primeraFechaUsuario[f.user_id] || f.created_at < primeraFechaUsuario[f.user_id])) {
          primeraFechaUsuario[f.user_id] = f.created_at;
        }
        if (f.created_at && f.created_at >= hace30d) usuariosActivos30d.add(f.user_id);
        if (clave === "gastos" && f.created_at) {
          if (!ultimaFechaGastoPorUsuario[f.user_id] || f.created_at > ultimaFechaGastoPorUsuario[f.user_id]) {
            ultimaFechaGastoPorUsuario[f.user_id] = f.created_at;
          }
          if (f.created_at >= hace30d) {
            activos30d.add(f.user_id);
            if (f.created_at >= hace7d) activos7d.add(f.user_id);
            if (f.created_at >= hace24h) activos24h.add(f.user_id);
            if (!diasConGastoPorUsuario30d[f.user_id]) diasConGastoPorUsuario30d[f.user_id] = new Set();
            diasConGastoPorUsuario30d[f.user_id].add(f.created_at.slice(0, 10));
          }
        }
      }
      usoPorSeccion[clave] = { usuariosConDatos: usuariosConDatos.size, activos30d: usuariosActivos30d.size };
      conteoPorTablaPorUsuario[clave] = conteoUsuario;
      primeraFechaPorTablaPorUsuario[clave] = primeraFechaUsuario;
    }

    // Retención: de los usuarios con antigüedad suficiente para que la
    // ventana ya haya "corrido" (registrados hace más de 7/30 días), ¿qué
    // % sigue activo? Es la señal real de si la gente se queda o prueba una
    // vez y se va -- distinto de "activos" (que no distingue antigüedad).
    const elegiblesD7 = usuarios.filter((u) => u.created_at <= hace7d);
    const elegiblesD30 = usuarios.filter((u) => u.created_at <= hace30d);
    const retenidosD7 = elegiblesD7.filter((u) => activos7d.has(u.id)).length;
    const retenidosD30 = elegiblesD30.filter((u) => activos30d.has(u.id)).length;
    const retencionD7 = elegiblesD7.length ? retenidosD7 / elegiblesD7.length : null;
    const retencionD30 = elegiblesD30.length ? retenidosD30 / elegiblesD30.length : null;

    // Riesgo de abandono: se activaron (llegaron a crear una cuenta) pero
    // no registran un gasto hace más de 10 días, o nunca -- lista accionable
    // para contactar directamente, no solo un número.
    const hace10d = new Date(ahora - 10 * 24 * 60 * 60 * 1000).toISOString();
    const usuariosRiesgo = usuarios
      .filter((u) => usuariosConCuenta.has(u.id))
      .filter((u) => {
        const ultima = ultimaFechaGastoPorUsuario[u.id];
        return !ultima || ultima < hace10d;
      })
      .map((u) => ({
        correo: u.email ?? null,
        fechaAlta: u.created_at,
        ultimaActividad: ultimaFechaGastoPorUsuario[u.id] || null,
      }))
      .sort((a, b) => (a.ultimaActividad || "").localeCompare(b.ultimaActividad || ""));

    // Embudo de activación: registro -> primera cuenta -> primer gasto, con
    // cuánto tarda cada paso en promedio (mide fricción real del onboarding).
    const diasEntre = (a: string, b: string) => (new Date(b).getTime() - new Date(a).getTime()) / (24 * 60 * 60 * 1000);
    const promedio = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
    const tiemposRegistroACuenta: number[] = [];
    const tiemposCuentaAGasto: number[] = [];
    for (const u of usuarios) {
      const fechaCuenta = primeraFechaPorTablaPorUsuario.cuentas?.[u.id];
      const fechaGasto = primeraFechaPorTablaPorUsuario.gastos?.[u.id];
      if (fechaCuenta) tiemposRegistroACuenta.push(diasEntre(u.created_at, fechaCuenta));
      if (fechaCuenta && fechaGasto) tiemposCuentaAGasto.push(diasEntre(fechaCuenta, fechaGasto));
    }
    const embudoActivacion = {
      registrados: totalUsuarios,
      conCuenta: usuariosConCuenta.size,
      conGasto: usoPorSeccion.gastos?.usuariosConDatos || 0,
      diasPromedioRegistroACuenta: promedio(tiemposRegistroACuenta),
      diasPromedioCuentaAGasto: promedio(tiemposCuentaAGasto),
    };

    // Uso real por pantalla y clics en redes sociales -- registro propio
    // (tabla eventos_uso, ver parte 49 de CONTEXTO_PROYECTO.md), reemplaza
    // cualquier "pixel"/session-replay de terceros. Nunca incluye contenido
    // de pantalla, solo "cuánto duró cada pantalla activa".
    const { data: eventos, error: errorEventos } = await admin
      .from("eventos_uso")
      .select("user_id, tipo, detalle, duracion_ms, creado_en");
    if (errorEventos) console.error("panel-admin-kpis: error leyendo eventos_uso:", errorEventos);

    const tiempoPorPantalla: Record<string, { vistas: number; duracionTotalMs: number }> = {};
    const clicsSociales: Record<string, number> = {};
    // "volando" vs "guardado" (parte 160): reemplaza el viejo checkbox
    // "vuelo desactivado" de Configuración -- ahora que la única forma de
    // dejar a Freaky quieto es arrastrarlo y aventarlo a su botón, esto mide
    // cuánto tiempo real (sumado entre todos los usuarios) pasa en cada
    // estado, para ver cuál prefiere la gente de verdad.
    const tiempoPorEstadoFreaky: Record<string, { veces: number; duracionTotalMs: number }> = {};
    // Señales 1 y 2 de "usuario activo real" (parte 192), por usuario,
    // últimos 30 días: en cuántos días distintos abrió alguna pantalla real
    // (no solo entró y salió), y cuánto tiempo total pasó en el chat de
    // Freaky (vista-ayuda-ia).
    const diasConsultaPorUsuario30d: Record<string, Set<string>> = {};
    const msFreakyPorUsuario30d: Record<string, number> = {};
    for (const ev of eventos || []) {
      if (ev.tipo === "pantalla") {
        if (!tiempoPorPantalla[ev.detalle]) tiempoPorPantalla[ev.detalle] = { vistas: 0, duracionTotalMs: 0 };
        tiempoPorPantalla[ev.detalle].vistas++;
        tiempoPorPantalla[ev.detalle].duracionTotalMs += Number(ev.duracion_ms || 0);
        if (ev.user_id && ev.creado_en && ev.creado_en >= hace30d) {
          if (!diasConsultaPorUsuario30d[ev.user_id]) diasConsultaPorUsuario30d[ev.user_id] = new Set();
          diasConsultaPorUsuario30d[ev.user_id].add(ev.creado_en.slice(0, 10));
          if (ev.detalle === "vista-ayuda-ia") {
            msFreakyPorUsuario30d[ev.user_id] = (msFreakyPorUsuario30d[ev.user_id] || 0) + Number(ev.duracion_ms || 0);
          }
        }
      } else if (ev.tipo === "clic_social") {
        clicsSociales[ev.detalle] = (clicsSociales[ev.detalle] || 0) + 1;
      } else if (ev.tipo === "freaky_estado") {
        if (!tiempoPorEstadoFreaky[ev.detalle]) tiempoPorEstadoFreaky[ev.detalle] = { veces: 0, duracionTotalMs: 0 };
        tiempoPorEstadoFreaky[ev.detalle].veces++;
        tiempoPorEstadoFreaky[ev.detalle].duracionTotalMs += Number(ev.duracion_ms || 0);
      }
    }
    const tiempoPorPantallaLista = Object.entries(tiempoPorPantalla)
      .map(([pantalla, v]) => ({
        pantalla,
        vistas: v.vistas,
        duracionTotalMs: v.duracionTotalMs,
        duracionPromedioMs: v.vistas ? Math.round(v.duracionTotalMs / v.vistas) : 0,
      }))
      .sort((a, b) => b.duracionTotalMs - a.duracionTotalMs);
    const tiempoPorEstadoFreakyLista = Object.entries(tiempoPorEstadoFreaky)
      .map(([estado, v]) => ({
        estado,
        veces: v.veces,
        duracionTotalMs: v.duracionTotalMs,
        duracionPromedioMs: v.veces ? Math.round(v.duracionTotalMs / v.veces) : 0,
      }))
      .sort((a, b) => b.duracionTotalMs - a.duracionTotalMs);

    // "Usuarios activos reales" (parte 192, pedido explícito del usuario):
    // las tarjetas de "Activos 24h/7d/30d" de arriba solo miden "¿registró
    // UN gasto?" -- eso cuenta igual a alguien que probó la app una vez y a
    // alguien que de verdad la usa. Aquí se combinan 3 señales reales de
    // los últimos 30 días y se exige al menos 2 de 3 (ni una sola señal
    // aislada, ni las 3 a la vez -- alguien que solo captura gastos
    // religiosamente sin nunca abrir a Freaky sigue siendo un usuario real):
    //   1. Consulta la app de verdad: abrió alguna pantalla real en 3+ días distintos.
    //   2. Habla con Freaky: pasó tiempo real (no un toque accidental) en su chat.
    //   3. Registra gastos con regularidad: capturó al menos un gasto en 3+ días distintos.
    const DIAS_MINIMOS_CONSULTA = 3;
    const MS_MINIMOS_FREAKY = 8000; // 8s -- filtra un toque accidental a la pantalla
    const DIAS_MINIMOS_GASTOS = 3;
    const SEÑALES_MINIMAS_ACTIVO_REAL = 2;
    let consultaAppCount = 0, hablaConFreakyCount = 0, registraGastosCount = 0;
    const usuariosActivosRealesLista: { correo: string | null; fechaAlta: string; consultaApp: boolean; hablaConFreaky: boolean; registraGastos: boolean }[] = [];
    for (const u of usuarios) {
      const consultaApp = (diasConsultaPorUsuario30d[u.id]?.size || 0) >= DIAS_MINIMOS_CONSULTA;
      const hablaConFreaky = (msFreakyPorUsuario30d[u.id] || 0) >= MS_MINIMOS_FREAKY;
      const registraGastos = (diasConGastoPorUsuario30d[u.id]?.size || 0) >= DIAS_MINIMOS_GASTOS;
      if (consultaApp) consultaAppCount++;
      if (hablaConFreaky) hablaConFreakyCount++;
      if (registraGastos) registraGastosCount++;
      const señales = [consultaApp, hablaConFreaky, registraGastos].filter(Boolean).length;
      if (señales >= SEÑALES_MINIMAS_ACTIVO_REAL) {
        usuariosActivosRealesLista.push({ correo: u.email ?? null, fechaAlta: u.created_at, consultaApp, hablaConFreaky, registraGastos });
      }
    }
    usuariosActivosRealesLista.sort((a, b) => a.fechaAlta.localeCompare(b.fechaAlta));
    const usoReal = {
      activosReales: usuariosActivosRealesLista.length,
      totalUsuarios,
      pctActivosReales: totalUsuarios ? usuariosActivosRealesLista.length / totalUsuarios : 0,
      señales: { consultaApp: consultaAppCount, hablaConFreaky: hablaConFreakyCount, registraGastos: registraGastosCount },
      usuarios: usuariosActivosRealesLista,
    };

    // Freaky (asistente IA): activación (quién canjeó/tiene acceso) y reportes
    // ("radiografía mensual") generados -- la señal más directa de que alguien
    // de verdad usa la IA, no solo que la tiene disponible.
    const { data: accesoIAFilas, error: errorAccesoIA } = await admin
      .from("accesos_ia_usuarios")
      .select("user_id");
    if (errorAccesoIA) console.error("panel-admin-kpis: error leyendo accesos IA:", errorAccesoIA);
    const usuariosConAccesoIASet = new Set((accesoIAFilas || []).map((a) => a.user_id));

    const { data: reportes, error: errorReportes } = await admin
      .from("reportes_financieros")
      .select("user_id, report_month, status, created_at, input_tokens, cached_input_tokens, output_tokens");
    if (errorReportes) console.error("panel-admin-kpis: error leyendo reportes_financieros:", errorReportes);

    const reportesCompletados = (reportes || []).filter((r) => r.status === "completed");
    const usuariosConReporte = new Set(reportesCompletados.map((r) => r.user_id));
    const mesActual = new Date().toISOString().slice(0, 7);
    const reportesDelMes = reportesCompletados.filter((r) => r.report_month === mesActual);
    const reportesEsteMes = reportesDelMes.length;

    const reportesPorUsuario: Record<string, number> = {};
    for (const r of reportesCompletados) {
      reportesPorUsuario[r.user_id] = (reportesPorUsuario[r.user_id] || 0) + 1;
    }

    // Consumo de tokens de OpenAI -- se guarda en cada radiografía generada
    // desde que existe la función (ver radiografia-mensual). No se convierte
    // a dólares aquí a propósito: el precio por token cambia y no queremos
    // que el panel muestre un costo inventado/desactualizado -- el panel
    // deja capturar el precio vigente y calcula el estimado ahí mismo.
    const sumarTokens = (lista: typeof reportesCompletados) =>
      lista.reduce(
        (acc, r) => ({
          input: acc.input + (r.input_tokens || 0),
          cachedInput: acc.cachedInput + (r.cached_input_tokens || 0),
          output: acc.output + (r.output_tokens || 0),
        }),
        { input: 0, cachedInput: 0, output: 0 },
      );
    const tokensTotal = sumarTokens(reportesCompletados);
    const tokensMes = sumarTokens(reportesDelMes);

    const preferenciasPorUsuario: Record<string, {
      avatar_asesor: string | null; idioma_preferido: string | null; tema_preferido: string | null;
      sin_anuncios: boolean | null; influencer_codigo: string | null; ia_gratis_meses: number | null;
    }> = {};
    for (const p of preferencias || []) {
      preferenciasPorUsuario[p.user_id] = p;
    }

    // Detalle por usuario -- para soporte/entender uso real. A propósito NO
    // incluye montos ni información financiera real de nadie (saldos,
    // deudas, ingresos en pesos): solo conteos y metadatos de cuenta. Ver
    // nota de privacidad en la parte 40 de CONTEXTO_PROYECTO.md.
    const detalleUsuarios = usuarios.map((u) => {
      const pref = preferenciasPorUsuario[u.id];
      // Mismas 3 señales y mismo umbral que usoReal (arriba) -- para que
      // "activo real" signifique lo mismo en toda la pantalla de admin, en
      // vez de inventar un segundo criterio aquí. A diferencia de
      // usuariosActivosRealesLista (que solo guarda a quien ya califica),
      // aquí se calcula para TODOS -- es justo lo que pidió el usuario:
      // poder verlo por persona en la tabla de Usuarios, no solo el
      // conteo global.
      const consultaApp = (diasConsultaPorUsuario30d[u.id]?.size || 0) >= DIAS_MINIMOS_CONSULTA;
      const hablaConFreaky = (msFreakyPorUsuario30d[u.id] || 0) >= MS_MINIMOS_FREAKY;
      const registraGastos = (diasConGastoPorUsuario30d[u.id]?.size || 0) >= DIAS_MINIMOS_GASTOS;
      const señalesActivo = [consultaApp, hablaConFreaky, registraGastos].filter(Boolean).length;
      return {
        id: u.id,
        correo: u.email ?? null,
        fechaAlta: u.created_at,
        ultimoLogin: u.last_sign_in_at,
        proveedor: u.proveedor,
        // banned_until en el futuro lejano (ver DURACION_BAN_PERMANENTE en
        // admin-usuarios) = suspendida; null o una fecha ya pasada = activa.
        suspendida: !!u.banned_until && new Date(u.banned_until).getTime() > Date.now(),
        activoReal: señalesActivo >= SEÑALES_MINIMAS_ACTIVO_REAL,
        consultaApp,
        hablaConFreaky,
        registraGastos,
        cuentas: conteoPorTablaPorUsuario.cuentas?.[u.id] || 0,
        gastos: conteoPorTablaPorUsuario.gastos?.[u.id] || 0,
        ingresos: conteoPorTablaPorUsuario.ingresos?.[u.id] || 0,
        deudas: conteoPorTablaPorUsuario.deudas?.[u.id] || 0,
        bienes: conteoPorTablaPorUsuario.bienes?.[u.id] || 0,
        acciones: conteoPorTablaPorUsuario.acciones?.[u.id] || 0,
        avatarAsesor: pref?.avatar_asesor ?? null,
        idioma: pref?.idioma_preferido ?? null,
        tema: pref?.tema_preferido ?? null,
        accesoIA: usuariosConAccesoIASet.has(u.id),
        reportesGenerados: reportesPorUsuario[u.id] || 0,
        sinAnuncios: !!pref?.sin_anuncios,
        influencerCodigo: pref?.influencer_codigo ?? null,
        iaGratisMeses: pref?.ia_gratis_meses ?? null,
      };
    });

    return jsonResponse({
      crecimiento: {
        totalUsuarios,
        nuevosHoy,
        nuevos7d,
        nuevos30d,
        registrosPorDia,
      },
      activacion: {
        usuariosConCuenta: usuariosConCuenta.size,
        totalUsuarios,
        tasaActivacion: totalUsuarios ? usuariosConCuenta.size / totalUsuarios : 0,
        // Listas de correos detrás de cada número -- para las tarjetas
        // clickeables del panel (parte 192).
        usuariosConCuentaCorreos: correosDe(usuariosConCuenta),
      },
      uso: {
        activos24h: activos24h.size,
        activos7d: activos7d.size,
        activos30d: activos30d.size,
        activos24hCorreos: correosDe(activos24h),
        activos7dCorreos: correosDe(activos7d),
        activos30dCorreos: correosDe(activos30d),
        retencionD7,
        retencionD30,
        elegiblesRetencionD7: elegiblesD7.length,
        elegiblesRetencionD30: elegiblesD30.length,
        retenidosD7,
        retenidosD30,
      },
      usoReal,
      riesgo: {
        usuarios: usuariosRiesgo,
      },
      embudoActivacion,
      salud: {
        solicitudesPendientes: solicitudesPendientes ?? null,
        errores24h: errores24h ?? null,
        erroresTop7d,
      },
      audiencia: {
        gastoPorCategoria,
        ingresoPromedioMensual,
        usuariosConIngresoDeclarado: ingresosUsuarios.length,
      },
      configuracion: {
        avatar: contarValores("avatar_asesor"),
        idioma: contarValores("idioma_preferido"),
        tema: contarValores("tema_preferido"),
        notifGastos: contarValores("notif_gastos_frecuencia"),
        notifSaldos: contarValores("notif_saldos_frecuencia"),
        notifReporteMes: contarBooleano("notif_reporte_mes"),
        diasAvisoTarjetaPromedio,
        usuariosConDiasAvisoTarjeta: diasAvisoTarjeta.length,
      },
      usoPantallas: {
        pantallas: tiempoPorPantallaLista,
        clicsSociales,
      },
      adquisicion: {
        fuentes: contarValores("origen_registro"),
      },
      usoPorSeccion,
      freaky: {
        usuariosConAccesoIA: usuariosConAccesoIASet.size,
        usuariosConReporte: usuariosConReporte.size,
        reportesGenerados: reportesCompletados.length,
        reportesEsteMes,
        tokensTotal,
        tokensMes,
        tiempoPorEstado: tiempoPorEstadoFreakyLista,
      },
      detalleUsuarios,
    });
  } catch (e) {
    console.error("panel-admin-kpis: error calculando KPIs:", e);
    return jsonResponse({ error: "internal_error", detalle: String(e) }, 500);
  }
});
