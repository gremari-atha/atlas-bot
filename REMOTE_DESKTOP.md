# Local Remote Desktop

Atlas Bot always runs Google Chrome in headed mode on a shared Xvfb desktop. The
Docker image exposes that desktop through noVNC so an operator can interact with
any visible Chrome window or tab for login, captcha, or other manual recovery.

## Configuration

Set a password before starting the Compose deployment:

```bash
export ATLAS_REMOTE_DESKTOP_PASSWORD='use-a-strong-password'
export ATLAS_REMOTE_DESKTOP_ENABLED=true
docker compose up --build -d
```

The noVNC endpoint is bound to the deployment host's loopback interface only:

```text
http://127.0.0.1:6080/vnc.html
```

The raw VNC port is not published. To use a different host port, set
`ATLAS_NOVNC_PORT` before starting Compose.

## Remote Access Through SSH

From an operator workstation, create an SSH tunnel:

```bash
ssh -L 6080:127.0.0.1:6080 user@server
```

Then open `http://127.0.0.1:6080/vnc.html` locally and enter the configured VNC
password.

## Desktop Usage

- Move the pointer to the bottom edge to reveal the auto-hidden tint2 taskbar.
- Each Chrome window appears as a separate taskbar button, including windows on
  other Openbox desktops.
- Use `Alt+Tab` or the Openbox desktop menu as alternative window selectors.
- Use Chrome's tab strip to select pages within a window.
- All Playwright browser contexts share this one desktop.
- Disconnect the viewer after manual intervention is complete.
- Human input and automation can act on the same page concurrently, so connect
  only when the automation is waiting for manual intervention.

## Optional Settings

```text
ATLAS_REMOTE_DESKTOP_ENABLED=true
ATLAS_NOVNC_PORT=6080
ATLAS_REMOTE_DESKTOP_WIDTH=1366
ATLAS_REMOTE_DESKTOP_HEIGHT=768
ATLAS_REMOTE_DESKTOP_DEPTH=24
```

Disabling remote desktop stops x11vnc and noVNC, but Chrome remains headed on
the internal Xvfb display.
