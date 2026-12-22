// 职责：判断套接字路径上的已有文件能否安全处理。
// 边界：纯判定，绑定与清理在 main.swift。
// 不变量：绝不替换不是套接字的已有文件。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import Darwin

public enum UnixSocketPathSafety {
    public static func isSocketMode(_ mode: mode_t) -> Bool {
        (mode & mode_t(S_IFMT)) == mode_t(S_IFSOCK)
    }

    public static func shouldRejectExistingPathAfterBindFailure(
        bindErrno: Int32,
        existingMode: mode_t?
    ) -> Bool {
        bindErrno == EADDRINUSE && existingMode.map { !isSocketMode($0) } == true
    }
}
