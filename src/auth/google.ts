/**
 * Login con Google Identity Services. Se pide solo el permiso de lectura de
 * Gmail y el token vive en el navegador: nada sale del dispositivo, no hay
 * servidor por medio.
 */

const GIS_SRC = 'https://accounts.google.com/gsi/client'
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly'
const TOKEN_KEY = 'pa.token.v1'
/** Marca de que el usuario cerró sesión a mano, para distinguirlo de un token caducado. */
const SIGNED_OUT_KEY = 'pa.signedOut.v1'
/**
 * Marca que usaban las versiones anteriores para intentar renovar el token sin
 * clic. Ya no se escribe: pedir el token fuera de un gesto del usuario hace que
 * el navegador bloquee la ventana de Google y la app se quede sin poder
 * conectar. Se sigue borrando para limpiar las instalaciones que la tengan.
 */
const CONSENT_KEY = 'pa.consent.v1'

interface TokenResponse {
  access_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}

interface TokenClient {
  requestAccessToken(options?: { prompt?: string; hint?: string }): void
  callback: (response: TokenResponse) => void
}

declare global {
  interface Window {
    google?: {
      accounts: {
        oauth2: {
          initTokenClient(config: {
            client_id: string
            scope: string
            callback: (response: TokenResponse) => void
            error_callback?: (error: { type?: string; message?: string }) => void
          }): TokenClient
          revoke(token: string, done?: () => void): void
        }
      }
    }
  }
}

let scriptPromise: Promise<void> | null = null
let tokenClient: TokenClient | null = null
let clientIdInUse = ''
/** La petición en curso. El cliente de Google es uno solo y reutiliza su callback. */
let pending: { resolve: (token: string) => void; reject: (error: Error) => void } | null = null

function loadGis(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve()
  if (scriptPromise) return scriptPromise
  scriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = GIS_SRC
    script.async = true
    script.defer = true
    script.onload = () => resolve()
    script.onerror = () => {
      scriptPromise = null
      reject(new Error('No se ha podido cargar el login de Google. ¿Hay conexión?'))
    }
    document.head.appendChild(script)
  })
  return scriptPromise
}

/** Lo que dice Google cuando el navegador no le deja abrir su ventana. */
const POPUP_BLOCKED = /popup.*(failed|blocked)|failed to open/i

function describeError(raw: string): string {
  if (POPUP_BLOCKED.test(raw)) {
    return 'El navegador ha bloqueado la ventana de Google. Vuelve a pulsar el botón; ' +
      'si sigue sin salir, abre la app y pulsa conectar sin tocar nada más antes.'
  }
  if (/popup.*closed|access_denied/i.test(raw)) return 'Se ha cerrado la ventana de Google sin conceder el permiso.'
  return raw
}

/**
 * Deja el cliente de Google listo. Devuelve null si el script aún no ha cargado.
 *
 * Es sincrono a proposito: pedir el token tiene que ocurrir en el mismo paso que
 * el clic del usuario. Si por el medio hay un `await`, el navegador considera
 * que la ventana no la ha pedido una persona y la bloquea, que es el famoso
 * "failed to open popup window".
 */
function buildClient(clientId: string): TokenClient | null {
  const oauth2 = window.google?.accounts?.oauth2
  if (!oauth2) return null
  if (tokenClient && clientIdInUse === clientId) return tokenClient

  tokenClient = oauth2.initTokenClient({
    client_id: clientId,
    scope: GMAIL_SCOPE,
    callback: (response) => {
      const waiting = pending
      pending = null
      if (!waiting) return
      if (response.error || !response.access_token) {
        waiting.reject(
          new Error(describeError(response.error_description ?? response.error ?? 'Permiso denegado.')),
        )
        return
      }
      const token = {
        accessToken: response.access_token,
        expiresAt: Date.now() + (response.expires_in ?? 3600) * 1000,
      }
      store(token)
      try {
        localStorage.removeItem(SIGNED_OUT_KEY)
      } catch {
        // Sin almacenamiento no hay marca que borrar.
      }
      waiting.resolve(token.accessToken)
    },
    error_callback: (error) => {
      const waiting = pending
      pending = null
      waiting?.reject(new Error(describeError(error.message ?? error.type ?? 'No se ha podido conectar con Google.')))
    },
  })
  clientIdInUse = clientId
  return tokenClient
}

/**
 * Carga el login de Google cuanto antes, sin bloquear nada. Hay que llamarlo al
 * arrancar: cuando el usuario pulse conectar, el cliente ya tiene que estar
 * hecho o se pierde el gesto esperando al script.
 */
export function preloadGoogle(clientId: string): void {
  void loadGis()
    .then(() => {
      buildClient(clientId)
    })
    .catch(() => {
      // Sin conexión no hay nada que preparar; ya avisará al pulsar.
    })
}

interface StoredToken {
  accessToken: string
  expiresAt: number
}

function readStored(): StoredToken | null {
  try {
    const raw = localStorage.getItem(TOKEN_KEY)
    if (!raw) return null
    const stored = JSON.parse(raw) as StoredToken
    // Cinco minutos de margen: una primera carga larga puede tardar un par de
    // minutos y no puede quedarse a medias porque el token caduque por el camino.
    return stored.expiresAt - 5 * 60_000 > Date.now() ? stored : null
  } catch {
    return null
  }
}

function store(token: StoredToken): void {
  try {
    localStorage.setItem(TOKEN_KEY, JSON.stringify(token))
  } catch {
    // Modo privado sin almacenamiento: se seguira pidiendo el token cada vez.
  }
}

export function storedToken(): string | null {
  return readStored()?.accessToken ?? null
}

/**
 * Si la ultima accion fue cerrar sesion. No es lo mismo que no tener token: un
 * token caducado deja la app funcionando con lo ya descargado, pero cerrar
 * sesion a mano tiene que llevar a la pantalla de entrada, o no hay forma de
 * saber si ha hecho algo.
 */
export function isSignedOut(): boolean {
  try {
    return localStorage.getItem(SIGNED_OUT_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Consigue un token de acceso.
 *
 * Los tokens de Google duran una hora y en una app sin servidor no hay forma de
 * guardar un token de refresco. Lo que sí se puede es pedir uno nuevo en
 * silencio (`silent`), sin ventanas ni clics, mientras la sesión de Google del
 * navegador siga viva y el permiso ya esté concedido. Es lo que evita tener que
 * darle a "volver a conectar" cada hora.
 *
 * Sin `silent`, Google abre su ventana de permisos, así que hay que llamarlo
 * desde un gesto del usuario o el navegador la bloquea.
 */
export function getAccessToken(
  clientId: string,
  options: { hint?: string } = {},
): Promise<string> {
  const cached = readStored()
  if (cached) return Promise.resolve(cached.accessToken)

  const client = buildClient(clientId)
  if (!client) {
    // El script todavía no está. Se pone a cargar y se pide al usuario que
    // repita: intentarlo luego, tras un await, acabaría con la ventana bloqueada.
    preloadGoogle(clientId)
    return Promise.reject(
      new Error('El acceso de Google aún se está cargando. Vuelve a pulsar en un segundo.'),
    )
  }

  if (pending) return Promise.reject(new Error('Ya hay una petición de permiso abierta.'))

  return new Promise<string>((resolve, reject) => {
    pending = { resolve, reject }
    // Sin `await` por el medio: esto va en el mismo paso que el clic.
    client.requestAccessToken({
      prompt: '',
      ...(options.hint ? { hint: options.hint } : {}),
    })
  })
}

/**
 * Olvida solo lo de la sesión, sin tocar partidos ni gastos. Es la salida
 * cuando el acceso se queda atascado: antes había que borrar todos los datos.
 */
export function resetAuth(): void {
  try {
    localStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(SIGNED_OUT_KEY)
    localStorage.removeItem(CONSENT_KEY)
  } catch {
    // Sin almacenamiento no hay nada que limpiar.
  }
  tokenClient = null
  clientIdInUse = ''
  pending = null
}

export function clearToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY)
  } catch {
    // Sin almacenamiento no hay nada que borrar.
  }
}

/**
 * Cierra sesion a peticion del usuario: borra el token y le pide a Google que
 * lo invalide.
 *
 * La revocacion va por HTTP y no por la libreria de Google, que solo esta
 * cargada si el usuario ha pulsado "conectar" en esta misma sesion: entrando
 * con el token ya guardado no existe, y el permiso se quedaba vivo en la
 * cuenta. Se lee el token en crudo, sin mirar si ha caducado, porque un token
 * caducado tambien conviene revocarlo.
 */
export async function forgetToken(): Promise<void> {
  let raw: StoredToken | null = null
  try {
    const stored = localStorage.getItem(TOKEN_KEY)
    if (stored) raw = JSON.parse(stored) as StoredToken
    localStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(CONSENT_KEY)
    localStorage.setItem(SIGNED_OUT_KEY, '1')
  } catch {
    // Sin almacenamiento no hay nada que borrar.
  }

  if (!raw?.accessToken) return
  try {
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(raw.accessToken)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
  } catch {
    // Si no hay red, el token caduca solo en una hora. Lo importante es que ya
    // no esta en el dispositivo.
  }
}
