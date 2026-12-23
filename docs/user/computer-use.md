# Computer use

Let agents work in the desktop apps on your computer, such as a design tool, a simulator, or an app you are building. An agent reads a window as its accessibility tree plus a screenshot, then clicks, types, and scrolls in it, usually without bringing the window forward or moving your pointer.

For websites, agents have the [built-in browser](./browser.md). For simulators and phones, they have [devices](./devices.md).

## Get started

1. Computer use is on by default. The **Agent computer use** switch is in **Settings → Devices → Computer use**, or **Settings → Threads** on mobile.
2. On macOS, grant the permissions listed under the switch.
3. Start a new thread, and ask the agent to use an app. Threads that were already open get the tools when their agent session next starts.

The setting belongs to an environment and covers all of its projects. Agents always control the computer that runs the environment, not the phone or browser you are using.

## What agents can reach

While the switch is on, agents can read and control the apps on that computer, including anything you are signed in to there: mail, chat, banking, admin consoles. What an agent reads, screenshots included, goes to that agent's model provider.

- It works in every [permission mode](./permission-modes.md) and in plan mode, and N9 doesn't ask you to approve each action. A supervised agent can still click and type in your apps.
- Threads started from a linked environment can't use it.
- N9's own windows are included. An agent can change N9 settings and answer approval requests, its own included, so the permission modes don't hold back an agent that uses this. Turn the switch off if you rely on them.
- Common password managers, such as 1Password and Bitwarden, are blocked.

Agents are told to ask you before they bring an app forward, because that takes over your screen, keyboard, and pointer.

Close apps and documents you don't want an agent to see. To stop access, turn the switch off. That also stops threads that are already running.

## macOS permissions

macOS asks for two permissions, both for **N9 Computer Use**, the helper app that comes with N9:

- **Accessibility**: read and control app windows.
- **Screen Recording**: take window screenshots and read window titles.

The setting shows whether each one is allowed and opens the permission window for it. The window opens on the computer that runs the environment, so if you are connected from elsewhere, finish the step at that computer or over screen sharing. The status updates when you come back to N9, or when you choose **Refresh**. An agent that is missing a permission can open the same window, but only you can allow it.

On macOS, computer use works only from the N9 desktop app. A server started with the `n9` command shows it as unavailable.

If System Settings lists **N9 Computer Use** as allowed but N9 still says it isn't, for example after an update, choose **Reset access** and allow both permissions again.

Keep the Mac unlocked while agents work. They can't see or control windows behind the lock screen.

## Platform limits

- **macOS**: actions run in the background. A few apps ignore background input, such as drags in some Electron apps and games, and have to come to the front.
- **Windows**: most controls work in the background. Right-clicks, drags, and keyboard shortcuts need the window in front, and some apps bring themselves forward.
- **Linux**: needs a desktop session with accessibility support (AT-SPI). On Wayland, agents can use controls through accessibility but can't send pointer or keyboard input, and screenshots work on KDE Plasma, Hyprland, and Sway but not on GNOME. The `.deb` package installs what computer use needs. With the AppImage or the `n9` command, install `python3`, `python3-gi`, `gir1.2-atspi-2.0`, `at-spi2-core`, `xdotool`, and `xclip` yourself; those are the Debian and Ubuntu names.

If the switch says the environment does not support this setting, update N9 on that computer.

An environment on a server without a desktop has no apps to control. The setting then shows why computer use isn't available.
