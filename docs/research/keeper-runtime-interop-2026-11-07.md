# Keeper CLI断流：WSL互操作诊断

2026-11-07，阿姨家三敌压力局和后续备团复核在尚未收到模型字符时反复退出。原日志只有`OSError`；增加无凭据的系统错误码和阶段后，定位为`errno=8 (ENOEXEC)`、`stage=upstream_open`。Windows curl未能启动，不是模型拒绝剧情或一次成功的叙事评估。

本机只读检查确认：`/proc/sys/fs/binfmt_misc/status`为enabled，`WSL_INTEROP`指向现存套接字，但`WSLInterop`注册项缺失，直接运行Windows命令返回Exec format error。经WSL自带`/init`启动同一固定程序成功。哪个进程移除注册项尚未锁定。

微软说明WSL2在虚拟机层注册Windows二进制解释器，实际由`/init`及互操作服务器启动Windows程序。[WSL原始技术说明](https://wsl.dev/technical-documentation/interop/)

Canonical说明多个发行版共享内核时，某发行版的binfmt服务退出可能影响其他发行版的注册项；因此不能简单把此故障归因于远端API。[Ubuntu原始说明](https://ubuntu.com/wsl/docs/stable/explanation/binfmt/)

修复只在受信任外层网络适配器执行：正常优先原固定Windows curl；仅ENOEXEC、现存互操作服务器、enabled状态且缺失WSLInterop注册时，用固定`/init`加完全相同argv再试一次。其他错误、禁用状态、缺少互操作服务器均不重试。不改系统注册项，不新增模型可用命令，不改变账号、目标端点、代理、请求体或凭据边界。测试检查重试前后参数和原始请求体一致，以及其他错误不触发。

原始负例：`tmp/keeper-aunt-breach-20261107-a/`、`...-b/`、`keeper-aunt-prepare-20261107-p/`、`...-q/`、`...-r/`及网络探针；本地证据不会因后续修复覆盖。修复后的真实生成与长跑必须另列结果，单独启动一个命令成功不等于完整通道验收。
