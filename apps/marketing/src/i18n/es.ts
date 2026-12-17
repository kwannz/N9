import type { Messages } from "./en";

export const es: Messages = {
  layout: {
    defaultTitle: "N9",
    defaultDescription: "N9. El panel de control de código abierto para agentes de programación.",
    socialImageAlt:
      "N9: el panel de control de código abierto para agentes de programación, con Claude Code, Codex, OpenCode, Grok Build, Muse Code y Antigravity.",
    homeLabel: "Inicio de N9",
    docs: "Docs",
    download: "Descargar",
    faq: "FAQ",
    about: "Acerca de",
    starsLabel: "Dale una estrella a N9 en GitHub, {stars} estrellas",
    githubStars: "{stars} estrellas en GitHub",
    language: "Idioma",
    iosApp: "App para iOS",
    androidApp: "App para Android",
    terms: "Términos",
    privacy: "Privacidad",
    security: "Seguridad",
  },
  home: {
    title: "N9 | El panel de control de código abierto para agentes de programación",
    description: "N9. El panel de control de código abierto para agentes de programación.",
    heroTitle: ["El panel de control", "de código abierto", "para agentes de código."],
    heroSub:
      "Orquesta Claude Code, Codex, Antigravity, OpenCode, Grok Build y Muse Code desde un solo lugar. Usa tu propia suscripción o inicia sesión en Berserk. Haz un fork del proyecto entero.",
    downloadForMac: "Descargar para macOS",
    downloadForWindows: "Descargar para Windows",
    downloadForLinux: "Descargar para Linux",
    downloadForIos: "Descargar para iOS",
    downloadForAndroid: "Descargar para Android",
    sourceLink: "Roba nuestro código (legalmente)",
    alsoOnPhone: "También en tu teléfono:",
    screenshotAlt: "N9 ejecutando subagentes de Claude, Codex, Muse y Gemini en un mismo hilo",
    endorsementsTitle: "Tolerado por más de {users} desarrolladores",
    endorsementsSub: "Algunos hasta tuitearon cosas buenas.",
    endorsementsLabel: "Opiniones de desarrolladores",
    readPost: "Leer la publicación de {handle} en X",
    harnessTitle: "Tu suscripción, o Berserk",
    harnessBody:
      "Conecta Claude Code, Codex, Antigravity, OpenCode, Grok Build o Muse Code con las credenciales que ya tienes. ¿Sin suscripción? Inicia sesión en Berserk dentro de N9 y configurará Claude Code, Codex y N9 Harness por ti.",
    noexpCta: "Recarga NOEXP en ai.noexp.net",
    googleSignIn: "Inicio de sesión con Google",
    harnessPoints: [
      "Tu plan, o saldo prepago de Berserk o NOEXP.",
      "Cambia de modelo a mitad del hilo.",
      "Nuevas integraciones cada semana.",
    ],
    gitVisualLabel:
      "Ilustración del flujo de Git en N9: revisar un diff, hacer commit y push de los cambios y abrir un pull request.",
    prReady: "Listo",
    prCommits: "3 commits",
    viewDiff: "Ver diff",
    openPullRequest: "Abrir pull request",
    commitPush: "Commit y push",
    gitTitle: "Un botón para hacer commit, push y abrir un PR.",
    gitBody:
      "Cada hilo de agente escribe en su propia rama. Cuando está listo, un botón abre el PR en GitHub con título, descripción y changelog generados. Sin malabares en la terminal.",
    gitPoints: [
      "Títulos y descripciones de PR generados automáticamente",
      "Revisa el diff en la app antes de hacer push",
      "Crea PRs en borrador, apílalos o modifícalos",
      "Funciona con tu autenticación de GitHub actual",
    ],
    openTitle: "Si algo no te gusta, haz un fork.",
    openPoints: [
      { lead: "Cambia la interfaz.", rest: "Rediseña cada pantalla a tu gusto." },
      { lead: "Añade un agente.", rest: "Integra tus propias herramientas, modelos y flujos." },
      { lead: "Publica tu propia versión.", rest: "Alójala tú mismo o distribúyela como tuya." },
    ],
    stars: "{stars} estrellas",
    forkOnGithub: "Hacer fork en GitHub",
    browseSource: "Ver el código",
    ctaTitle: "Tus agentes merecen algo mejor que una terminal.",
    ctaSub:
      "N9 es gratis, de código abierto y rápido. Instálalo, conecta la herramienta que ya pagas y deja que tus agentes se pongan a trabajar.",
    otherPlatforms: "Otras plataformas",
    stepsTitle: "¿Cómo empiezo?",
    stepsSub: "Tres pasos desde la descarga hasta tu primer hilo con un agente.",
    steps: [
      {
        title: "Instala N9",
        body: "Descarga la app de escritorio, o compila desde el código y ejecuta la CLI.",
        code: "pnpm install && pnpm run dev",
      },
      {
        title: "Inicia sesión en un agente",
        body: "N9 controla los agentes que ya tienes en tu máquina. Inicia sesión en cualquiera de ellos una vez, o en Berserk desde Settings → Providers.",
        code: "claude auth login",
      },
      {
        title: "Abre un proyecto y empieza un hilo",
        body: "Elige una carpeta, un agente y un modelo, y describe la tarea.",
        code: "n9 .",
      },
    ],
    faqTeaserTitle: "Preguntas frecuentes",
    faqTeaserMore: "Ver todas las preguntas",
  },
  download: {
    title: "Descarga N9 para macOS, Windows y Linux | N9",
    description:
      "N9 es una compilación personal. Los enlaces apuntan a las versiones de escritorio y móvil del proyecto original.",
    breadcrumb: "Descargar",
    heading: "Descargar N9",
    channelLabel: "Canal de versiones",
    stable: "Estable",
    nightly: "Nightly",
    intelNote: "¿Tienes un Mac con Intel? {link}.",
    intelLink: "Descarga la versión x64",
    armNote: "¿Usas ARM? Descarga el {deb} o el {appimage} para arm64.",
    mobile: "Móvil",
    iphoneIpad: "iPhone y iPad",
    terminal: "Terminal",
    tryOnce: "O pruébalo sin instalar nada:",
    allBuilds: "Todas las compilaciones están en la {link}",
    releasesPage: "página de versiones de GitHub",
    builtAgo: "Compilada {age}",
    releasesFallback: "Versiones",
  },
  faq: {
    title: "Preguntas frecuentes de N9: instalación, agentes, precio y privacidad | N9",
    description:
      "Respuestas sobre N9: cuánto cuesta, qué agentes de programación admite, si tu código sale de tu máquina y cómo arreglar un proveedor que no aparece.",
    breadcrumb: "FAQ",
    heading: "Preguntas frecuentes",
    intro: "Respuestas cortas. Las largas están en la documentación.",
    groups: [
      {
        title: "Lo básico",
        items: [
          {
            q: "¿Qué es N9?",
            a: "Un cliente de escritorio y web para agentes de programación. Controla Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx y cualquier agente ACP desde una sola interfaz.",
          },
          {
            q: "¿N9 es un agente?",
            a: "No. N9 no ejecuta ningún modelo. Necesita al menos un agente instalado y con sesión iniciada en tu máquina, y lo controla por ti.",
          },
          {
            q: "¿Cuánto cuesta N9?",
            a: "N9 es gratis. Sigue pagando a tu propio proveedor de agentes o modelos, o recarga una cuenta prepago de Berserk en api.berserkapi.com:20898 (o de NOEXP en ai.noexp.net).",
          },
          {
            q: "¿Por qué usar N9 en lugar de la app del propio agente?",
            a: "Todos los agentes están en un solo lugar, puedes cambiar de modelo a mitad del hilo, cada hilo puede trabajar en su propio worktree de Git y un hilo terminado se convierte en un pull request con un botón.",
          },
        ],
      },
      {
        title: "Agentes y cuentas",
        items: [
          {
            q: "¿Qué es Berserk?",
            a: "La forma recomendada de obtener modelos en N9: una pasarela de modelos prepago en api.berserkapi.com:20898. Inicia sesión en Settings → Providers y N9 configura Claude Code, Codex y N9 Harness para cada grupo de tu cuenta y usa Berserk en los hilos nuevos. Las recargas y la facturación las gestiona Berserk.",
          },
          {
            q: "¿Qué es NOEXP?",
            a: "Una pasarela de modelos prepago alternativa en ai.noexp.net que funciona igual que Berserk: inicia sesión en Settings → Providers y N9 configura Claude Code, Codex y N9 Harness para cada grupo. Las recargas, los reembolsos y la privacidad siguen los términos de NOEXP en ai.noexp.net/legal.",
          },
          {
            q: "¿Puedo usar mi suscripción de Claude Code o Codex?",
            a: "Sí. Inicia sesión con la CLI del propio agente (por ejemplo `claude auth login` o `codex login`) y N9 la detecta.",
          },
          {
            q: "¿Puedo usar una clave de API u OpenRouter?",
            a: "Sí. Añade otra instancia de proveedor en Settings → Providers con sus propias variables de entorno y endpoint. Tu configuración de suscripción se queda como está.",
          },
          {
            q: "¿N9 admite modelos locales?",
            a: "No. N9 se centra en agentes de programación de vanguardia.",
          },
          {
            q: "¿Por qué no aparece mi agente?",
            a: "Normalmente su CLI no está instalada, no tiene sesión iniciada o no está en el PATH de la máquina que ejecuta N9. Inicia sesión allí primero y define Binary path en Settings → Providers si usas un gestor de versiones.",
          },
        ],
      },
      {
        title: "Privacidad y datos",
        items: [
          {
            q: "¿Mi código pasa por los servidores de N9?",
            a: "No. El código y los prompts van directamente de tu máquina al proveedor que elegiste.",
          },
          {
            q: "¿N9 recopila telemetría?",
            a: "Esta versión no envía eventos de uso, informes de errores ni trazas de conexión.",
          },
        ],
      },
      {
        title: "Instalación y plataformas",
        items: [
          {
            q: "¿En qué sistemas funciona N9?",
            a: "macOS, Windows y Linux, como app de escritorio y como CLI. En Windows también puedes ejecutar agentes dentro de WSL.",
          },
          {
            q: "¿Puedo usar N9 desde otra máquina?",
            a: "Sí. Ejecuta `n9 up` en la máquina donde corren tus agentes y conéctate por tu red local o Tailscale.",
          },
          {
            q: "Los worktrees me están llenando el disco. ¿Cómo los limpio?",
            a: "Activa la limpieza automática, o pulsa Delete now, en Settings → Worktrees → Cleanup.",
          },
        ],
      },
    ],
    docsCta: "¿Sigues atascado? La documentación cubre cada ajuste.",
    docsLink: "Abrir la documentación",
  },
  about: {
    title: "Acerca de N9: un cliente para los agentes de programación que ya usas | N9",
    description:
      "N9 es un cliente gratuito y de código abierto para Claude Code, Codex y otros agentes de programación. Se ejecuta en tu máquina y no revende tokens.",
    breadcrumb: "Acerca de",
    heading: "Acerca de N9",
    lead: "N9 es una interfaz rápida para los agentes de programación que ya pagas.",
    paragraphs: [
      "Cada agente de programación trae su propia terminal o app. En cuanto usas más de uno, vas saltando entre ventanas, pierdes contexto entre ellas y repites a mano los mismos pasos de Git.",
      "N9 reúne todos los agentes en un solo lugar. Se ejecuta en tu propia máquina, habla con los agentes en los que has iniciado sesión y deja tus suscripciones y tu código donde están.",
    ],
    principlesTitle: "Lo que defendemos",
    principles: [
      {
        lead: "Tu suscripción sigue siendo tuya.",
        rest: "N9 nunca revende tokens ni se interpone entre tú y tu proveedor.",
      },
      {
        lead: "Tu código se queda en local.",
        rest: "Sin telemetría ni relay alojado en esta versión.",
      },
      {
        lead: "La velocidad es una función.",
        rest: "La medimos, y un frame perdido cuenta como bug.",
      },
      { lead: "El código es abierto.", rest: "Si algo no te gusta, cámbialo." },
    ],
    contactTitle: "Contacto",
    contactBody: "Preguntas, bugs e ideas van a {link}.",
    contactLink: "el issue tracker",
  },
};
