// 职责：把 SSH 失败的英文原文归类，用界面语言说明卡在哪一步、该怎么办。
// 边界：只匹配 OpenSSH 与 packages/ssh 的报错文字；不发起连接，不决定是否重试。
// 不变量：原文总是附在说明之后；认不出的报错返回 null，由调用方显示原文。
import { msg } from "gt-react";

import { m } from "../i18n/messages";

type SshFailure = readonly [pattern: RegExp, explain: () => string];

// First match wins. N9's own messages come first, because they can quote ssh output.
const SSH_FAILURES: ReadonlyArray<SshFailure> = [
  [
    /host key for .* has changed since it was trusted/u,
    () =>
      m(
        msg(
          "The identity of this host has changed, so N9 did not connect. Either the host was reinstalled or another machine is answering in its place. If you expect the change, remove the old key with ssh-keygen -R, connect once in a terminal and check the new fingerprint.",
        ),
      ),
  ],
  [
    /Host key verification failed|could not verify the host key/u,
    () =>
      m(
        msg(
          "This computer has not trusted this host yet. Connect to it once with ssh in a terminal, check the fingerprint and accept it, then try again here.",
        ),
      ),
  ],
  [
    /refuses SSH port forwarding/u,
    () =>
      m(
        msg(
          "Signing in worked, but the host's SSH server forbids port forwarding, which N9 needs. Ask for “AllowTcpForwarding local” in its sshd_config.",
        ),
      ),
  ],
  [
    /did not run N9's command/u,
    () =>
      m(
        msg(
          "Signing in worked, but the host did not run N9's command. The account may not be allowed to run commands, or a file such as ~/.bashrc exits or starts another program. Change that for non-interactive use, then try again.",
        ),
      ),
  ],
  [
    /mounted noexec/u,
    () =>
      m(
        msg(
          "The home directory on the host does not allow programs to run. Remount it without noexec, or link ~/.n9 to a directory that allows them.",
        ),
      ),
  ],
  [
    /has no N9 release archive/u,
    () =>
      m(
        msg(
          "N9 has no version for this host's system or processor. It needs Linux on x86_64, macOS on Apple silicon, or Windows on x64.",
        ),
      ),
  ],
  [
    /executable does not run on this host/u,
    () =>
      m(
        msg(
          "N9 was installed on the host but cannot start there. On Linux it needs glibc 2.28 or newer; Alpine does not work.",
        ),
      ),
  ],
  [
    /Installing it takes about .* are free|No space left on device|Disk quota exceeded/u,
    () =>
      m(
        msg(
          "The disk on the host is full. Free some space there, or link ~/.n9 to a larger disk, then try again.",
        ),
      ),
  ],
  [
    /N9 cannot write to|Read-only file system/u,
    () =>
      m(
        msg(
          "N9 cannot write to its folder on the host. Check who owns ~/.n9 and that it is writable, then try again.",
        ),
      ),
  ],
  [
    /Remote host needs (?:tar|gzip)/u,
    () =>
      m(
        msg(
          "The host is missing a tool that N9 needs to unpack itself. Install the one named below, then try again.",
        ),
      ),
  ],
  [
    /redirected to an untrusted host/u,
    () =>
      m(
        msg(
          "The download of N9 was sent to an address N9 does not trust, so it stopped. A network sign-in page or a proxy on the host can cause this. Sign in to that network or turn the proxy off, then try again.",
        ),
      ),
  ],
  [
    /could not be installed on/u,
    () =>
      m(
        msg(
          "N9 could not be downloaded or copied to the host. Check the network and proxy on both machines, then try again.",
        ),
      ),
  ],
  [
    /still upgrading its database/u,
    () =>
      m(
        msg(
          "N9 on the host is still upgrading its database. It keeps going without this connection, so try again in a few minutes.",
        ),
      ),
  ],
  [
    /The host killed it, usually because memory ran out/u,
    () =>
      m(
        msg(
          "The host stopped N9 while it was starting, usually because its memory ran out. N9 needs about 500 MB of free memory there. Free some, then try again.",
        ),
      ),
  ],
  [
    /did not become ready|is still shutting down/u,
    () =>
      m(
        msg(
          "N9 on the host did not start in time. The host may be busy or short of memory. Try again; if it keeps failing, the log lines below say why.",
        ),
      ),
  ],
  [
    /Permission denied \(|Too many authentication failures|Authentication failed/iu,
    () =>
      m(
        msg(
          "The host did not accept the sign-in. Check the user name and the password or key passphrase, and that your public key is in ~/.ssh/authorized_keys on the host.",
        ),
      ),
  ],
  [
    /Could not resolve hostname|hostname contains invalid characters/u,
    () =>
      m(
        msg(
          "The host name was not found. Check its spelling, your VPN or DNS, and its entry in ~/.ssh/config.",
        ),
      ),
  ],
  [
    /Connection refused/u,
    () =>
      m(
        msg(
          "The host refused the connection. Check the address and port, and that its SSH server is running.",
        ),
      ),
  ],
  [
    /timed out|No route to host|(?:Network|Host) is (?:unreachable|down)|not responding|did not come up within/iu,
    () =>
      m(
        msg(
          "The host does not answer. Check that it is on, that this computer is online, and that no firewall blocks the SSH port.",
        ),
      ),
  ],
  [
    /kex_exchange_identification|Connection (?:closed|reset)|Broken pipe|client_loop|connection abort/iu,
    () =>
      m(
        msg(
          "The SSH connection was cut off. Check the network and the host's SSH server, then try again.",
        ),
      ),
  ],
];

/** What failed and what to do, followed by the original text; null for an unknown failure. */
export function explainSshFailure(message: string): string | null {
  const failure = SSH_FAILURES.find(([pattern]) => pattern.test(message));
  return failure === undefined ? null : `${failure[1]()}\n\n${message}`;
}
