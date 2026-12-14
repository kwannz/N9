---- MODULE MCClientSyncOutbox ----
\* 职责：ClientSyncOutbox 的有界模型实例入口，声明命令、标签页、瞬态与断连常量。
\* 边界：只扩展规格并绑定常量，不新增状态变量或改变状态转移语义。
\* 不变量：有界常量足以覆盖认领/取消/降级/清理全部核心动作，且不引入激活注错。
EXTENDS ClientSyncOutbox
\* 有界常量：两条命令覆盖替换/精确清理，两个标签页覆盖断连重连，瞬态失败与断连各一次。
CommandsVal == {"c1", "c2"}
TabsVal == {"t1", "t2"}
MaxTransientVal == 1
MaxDisconnectsVal == 1
====
