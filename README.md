# StreamUP — Gestor Seguro de Subidas SFTP (Contraparte de StreamDM)

**StreamUP** es la contraparte visual y funcional de **StreamDM**: un gestor de código abierto multiplataforma (**Windows 10/11** de 32/64 bits y **Linux**) con la misma estética oscura/clara estilo IDM, diseñado para vigilar una carpeta de origen local y subir sus archivos de forma automática, cifrada y discreta hacia una carpeta destino en un servidor SSH/SFTP.

---

## Descargar StreamUP (Instaladores listos para usar)

Descarga directamente el ejecutable o paquete para tu sistema operativo **(no necesitas instalar Node.js)**:

| Sistema operativo | Formato | Descarga directa |
| --- | --- | --- |
| **Windows 10 / 11** (`32` y `64` bits) | Instalador universal `.exe` (`NSIS`) | [Descargar StreamUP-Setup-1.1.0-Win10-Win11-x86-x64.exe](https://github.com/stream-developer/streamup/releases/latest/download/StreamUP-Setup-1.1.0-Win10-Win11-x86-x64.exe) |
| **Linux** (Ubuntu, Debian, Mint, Pop!_OS) | Paquete `.deb` (`amd64`) | [Descargar StreamUP-1.1.0-amd64.deb](https://github.com/stream-developer/streamup/releases/latest/download/StreamUP-1.1.0-amd64.deb) |
| **Linux** (Portable universal, cualquier distro) | `.AppImage` (`x86_64`) | [Descargar StreamUP-1.1.0-x86_64.AppImage](https://github.com/stream-developer/streamup/releases/latest/download/StreamUP-1.1.0-x86_64.AppImage) |
| **Linux** (Fedora, RHEL, openSUSE) | Paquete `.rpm` (`x86_64`) | [Descargar StreamUP-1.1.0-x86_64.rpm](https://github.com/stream-developer/streamup/releases/latest/download/StreamUP-1.1.0-x86_64.rpm) |

Ver todos los lanzamientos: **[Releases de StreamUP](https://github.com/stream-developer/streamup/releases/latest)**

---

## Capturas de pantalla

### Interfaz principal
![Interfaz principal de StreamUP](docs/screenshots/01-interfaz-principal.png)

### 1. Servidor SSH/SFTP y autenticación por clave privada
![Configuración del servidor SSH/SFTP](docs/screenshots/02-servidor-ssh.png)

### 2. Encapsulamiento de red y Kill-Switch estricto
![Encapsulamiento de red y Kill-Switch](docs/screenshots/03-encapsulamiento.png)

### 3. Carpetas (Origen y Destino separados) y reglas adicionales
![Configuración de carpetas origen y destino](docs/screenshots/04-carpetas-origen-destino.png)

### Explorador remoto SFTP integrado
![Explorador remoto SFTP](docs/screenshots/05-explorador-remoto-sftp.png)

### 4. Balance Anonimato / Velocidad (ajustable en tiempo real + cola estilo FileZilla)
| Velocidad Máxima (`25% / 75%` — `64` bloques) | Equilibrio Sigilo (`60% / 40%` — `32` bloques) | Sigilo Máximo (`100% / 0%` — `8` bloques) |
| :---: | :---: | :---: |
| ![Perfil Velocidad Máxima](docs/screenshots/06-privacidad-velocidad-maxima.png) | ![Perfil Equilibrio 60/40](docs/screenshots/07-privacidad-equilibrio-60-40.png) | ![Perfil Sigilo Máximo](docs/screenshots/08-privacidad-sigilo-maximo.png) |

---

## Características principales

- **Misma estética que StreamDM:** barra de menú superior, barra de iconos circulares, árbol lateral de categorías y colas, tabla de transferencias, menú contextual, diálogo de **Estado de subida** con mapa de bloques, **Programador de colas** y tema claro/oscuro.
- **Encapsulamiento de red configurable:**
  - **SFTP Directo:** cifrado SSH estricto solo con algoritmos modernos AEAD (`aes256-gcm@openssh.com`, `aes128-gcm@openssh.com`, `curve25519-sha256`; añade `chacha20-poly1305@openssh.com` automáticamente cuando el entorno lo soporta).
  - **Proxy SOCKS5 / Tor:** enrutamiento con resolución DNS remota (`SOCKS5h`) para evitar fugas DNS y compatibilidad nativa con servidores `.onion`.
  - **ProxyJump (Bastion SSH):** túnel SSH anidado a través de un servidor puente (opcionalmente enrutado también por SOCKS5/Tor).
  - **Kill-Switch estricto (activo por defecto):** si falla el proxy o el salto, se detiene de inmediato sin hacer *fallback* directo.
- **Autenticación SSH completa:**
  - Archivo de clave privada (`id_ed25519`, RSA, ECDSA) con o sin passphrase.
  - Contraseña normal (cifrada con el almacén seguro del sistema operativo mediante `safeStorage`: DPAPI en Windows / libsecret en Linux).
  - Modo interactivo (solo en memoria RAM, nunca se guarda en disco).
  - **Host Key Pinning (TOFU):** fija la huella `SHA-256` del servidor en la primera conexión y bloquea cambios inesperados (MITM).
- **Configuración genérica de carpetas (Origen y Destino separados):**
  - **Sección 1 — Carpeta de origen (local):** selector de carpeta, vigilante automático con espera de estabilidad (evita subir archivos a medias), filtro de extensiones ignoradas (`.part`, `.tmp`, `.streamdm`, etc.) y preservación opcional de subcarpetas.
  - **Sección 2 — Carpeta destino (remota):** ruta manual o **Explorador remoto SFTP integrado**, creación automática de subcarpetas y acción post-subida (*Mantener*, *Mover a subidos* o *Eliminar localmente* con borrado seguro opcional).
  - **Reglas adicionales opcionales:** permite añadir múltiples pares `(origen → destino)`.
- **Balance 60% Anonimato / 40% Velocidad (predeterminado):**
  - Nombres temporales aleatorios (`.up_<hash>.part`) + `RENAME` atómico al verificar el tamaño final.
  - Omisión de fechas locales (`mtime`/`atime`) en el servidor remoto.
  - *Jitter* inicial moderado (300–1800 ms) y bloques variables (64–256 KB) para reducir patrones rígidos sin sacrificar velocidad.
  - Concurrencia equilibrada (2 subidas paralelas), desconexión tras inactividad (15 s), redacción de usuarios/IPs en errores y bloqueo de suspensión (*Wake Lock*) durante transferencias activas.

---

## Instalación y compilación desde el código fuente

### Requisitos para desarrollo / compilación
- **Node.js 18+** (recomendado **Node.js 22 LTS**).

> Los usuarios finales que instalen el `.exe`, `.AppImage`, `.deb` o `.rpm` **no necesitan Node.js ni librerías externas**.

### Windows
```powershell
npm.cmd install --omit=optional
npm.cmd run generate:icons
npm.cmd test
npm.cmd start
# Para compilar el instalador universal x86 + x64:
npm.cmd run dist:win
```

### Linux
```bash
npm install --omit=optional
npm run generate:icons
npm test
npm start
# Para compilar .AppImage, .deb y .rpm:
npm run dist:linux
```

## Primer uso

1. Abre **Opciones → 1. Servidor SSH/SFTP**, introduce el servidor, puerto, usuario y elige tu modo de acceso (ej. archivo de clave `id_ed25519`). Pulsa **Probar conexión**.
2. En **2. Encapsulamiento**, elige **SFTP Directo**, **Proxy SOCKS5/Tor** (`127.0.0.1:9050`) o **ProxyJump**. Mantén activo el **Kill-Switch**.
3. En **3. Carpetas (Origen / Destino)**, selecciona tu carpeta local en **Sección 1** y tu ruta en el servidor en **Sección 2** (puedes usar **Explorar servidor**). Activa **Vigilar carpeta de origen automáticamente**.
4. En **4. Privacidad (60/40)**, verifica el balance (por defecto `60% Anonimato / 40% Velocidad`) y guarda.

## Licencia

Distribuido bajo licencia [MIT](LICENSE).
