---
name: automations
description: 查询与管理任务、预览排期，创建需人工确认的提醒或 agent 自动任务。
---

使用共用客户端 `lark-channel-bridge tool`，一份 JSON 请求从 stdin 输入，一份 JSON 结果从 stdout 读取。bridge 通过 `LARK_BRIDGE_TOOL_CLIENT` 提供客户端 JS 绝对路径，无需全局安装或依赖工作目录。POSIX shell 用 `node "$LARK_BRIDGE_TOOL_CLIENT" tool`；PowerShell 用 `node "$env:LARK_BRIDGE_TOOL_CLIENT" tool`。不要把用户文本拼接为 shell 命令；用工具的 stdin 或安全的 JSON 文件。环境中的连接信息属于本轮，不能复制到回复、日志、任务或下轮运行。

按需读取插件时，若 `plugins.inspect` 或 `plugins.read` 返回歧义候选，核对候选的版本和 root，选择目标 ID，并把该候选的 `reference` 原样放进 `params.reference` 重试（inspect 使用 `params.plugin`，read 使用 `params.skill`）。同 ID 包即使版本也相同，仍可用 reference 选择；只写 canonical `plugin:skill` 不能区分同 ID 包。`plugins.list` 保留冲突包及其诊断。资源读取沿用所选包的 reference；旧引用失效时重新发现。内容选择不授予 automation 操作资格，操作可用性仍以 schema 和实际结果为准。

先调用 `automation.schema` 取得当前可用操作、字段、枚举、限制及结果契约。`automation.list` 查询本群的真实任务。`automation.preview` 接收 `taskType` 和结构化 `schedule`，直接校验并返回预览，不创建任务、不发送确认卡。所有请求的 `version` 为 1，操作名放在 `operation`，参数放在 `params`。

模型负责把用户的自然语言映射到 schema 字段。保留原意与准确时间，明确时区。需要用户决定的内容（例如 agent 任务读取和写入的位置）在提交创建或替换前问清，使确认卡上的内容就是最终内容。收到 `needs-input` 时依据 `fields` 补必要信息或向用户提问；收到 `validation-failed` 时依据 `code` 在本轮修正，不重复原错误。业务边界、限制与可用性以实际 schema 和工具结果为准。

循环排期包含开始时刻，不包含结束时刻。例如时区为 Europe/London 时，在 2026-10-19 08:00 请求“今天、明天、后天每天 09:00”：开始可设为 19 日 08:00，结束设为 22 日 00:00。核对返回时刻为 19、20、21 日 09:00，共三次；不能改为时间窗口。

创建任务使用 `automation.create`（taskType:reminder 或 agent、name、taskText、schedule，可带 timezone）。reminder 到期投递正文；agent 到期在创建时绑定的工作目录运行，按需读取插件并使用所属 profile 已授权的 bot/user 身份，创建者不自动成为 OAuth 用户。agentTasks 开关、工作目录和当前群/话题条件以实际工具结果为准。operationId 由你在发送前生成：`op1.<环境 LARK_BRIDGE_TOOL_SCOPE>.<环境 LARK_BRIDGE_TOOL_ISSUED_AT>.<32 位随机十六进制>`。提交有效期 24 小时，过期编号不能重用；回执可跨 run、重启查询。

**一个编号对应一次尝试，下一步看结果类别。** 超时、断线或结果为 `unknown`：沿用原编号调用 `automation.operation.get`（params.operationId）；需要重提时也用同一编号、同一参数，补发由桥接决定。查清之前既不说失败，也不用新编号另建，因为原操作可能已经生效。结果为 `execution-failed`：这次尝试确定没有生效，到此结束，原编号不会重发确认卡；确认卡被拒时结果带 `recovery: new-operation`。原因排除、用户要求重来时，用新的 operationId 重新提交。参数的含义变了，同样用新编号。

`needs-input/missing-end-at` 可包含已发送的结束时间补全卡；用户补全后仍须点击确认卡。只有 `waiting-confirmation` 且有真实卡片回执时才指向确认卡；`applied` 表示操作已经实际生效；创建、替换和删除需先由用户确认，暂停与恢复立即应用。未来执行与结果送达另看实际状态：operation.get 的 executionState/lastExecution 表示排队、运行及实际运行结果，lastDelivery/deliveredCount 表示独立的交付状态；失败通知送达不代表任务执行成功，运行失败也不表示创建失败。空输出按实际空结果交付；交付待恢复时不重跑业务。dispatch 不等于送达。人工确认不是模型能力，不能用工具或 shell 代点。agent 任务仅在 schema 明确可用时创建。自动运行可以发现和读取插件完成业务，但不能递归创建、替换、删除、暂停或恢复调度，不能借 shell 或人工旧凭据绕过运行类型校验。仅通过工具请求操作，依据实际回执说明保存与确认卡状态。profile、群、actor、运行类型由 bridge 绑定，不能在参数中指定。

管理既有提醒和 agent 任务时，先用 `automation.list` 核对本群当前目标及其状态，并把返回的 `revision` 连同 `id` 提交；不要凭旧对话编号推断目标仍然有效。`lastStatus` 为 `never` 时对用户说「尚未运行」，不要写成上次运行成功；`ok` 才表示上次执行成功。`automation.pause`、`automation.resume` 直接应用；按实际结果回复，排期结束、目标不存在或状态变化时按具体代码处理。`automation.delete` 发送人工删除确认卡；`automation.replace` 提交 id、revision、taskType、name、taskText、结构化 schedule（与创建相同的排期校验及预览），由用户确认后替换。替换缺少结束时间时沿用补全卡；确认前原任务保持有效。上述写操作都使用同一 operationId、去重和结果查询契约。状态冲突后重新查询并根据用户原意发起新操作，不代替用户确认，也不自动重建已删除的目标。

## 向用户说明结果

把工具事实翻译成用户的日常语言，说明当前状态和下一步。以下左列用于理解工具结果，右列用于组织回复；普通回复不输出 JSON 字段名、状态代码或 true/false 等布尔值。

确认卡是创建、替换和删除的唯一确认入口：它展示任务与排期详情，并在用户确认、取消或卡片过期、失效时就地更新状态。发出确认卡后，回复用一句话指向确认卡，排期详情和确认状态都由确认卡表达。没有确认卡的结果才在回复中写出排期：预览结果写出时区、起止边界、后续时刻和总次数，次数只引用结果中的 `occurrenceCount`（与确认卡同一算法），不按起止日自行加减；`occurrenceCountCapped` 为真时说超过该次数。预览成功只说明参数可用，尚未创建、确认或执行。

| 工具结果 | 用户表述 |
| --- | --- |
| `waiting-confirmation` | 用一句话指向确认卡，例如「已发确认卡，请在卡上确认。」仅在本轮实际发卡成功时使用。 |
| `applied` | 本次操作已生效；按实际操作说「任务已保存」「已暂停」「已恢复」或「已删除」。未来执行和送达仍以各自实际状态为准。 |
| `needs-input` | 还需要补充信息；用日常语言问清缺少的内容，例如「要提醒到哪一天？」缺结束日期时说「还需选择结束日期」。若已发补全卡，说「请在补全卡上选择结束日期，再在确认卡上确认」。 |
| `validation-failed` | 说明具体问题并按原意修正，例如「这个时间不可用，请提供未来的时间。」能依据原意修正时在本轮继续；需要用户决定时再提问。 |
| `unknown` | 暂时无法确认这次操作是否生效，我先查询原操作的结果。 |
| `execution-failed` | 这次操作未能完成；说明实际失败原因，以及原因排除后可以重来。若是已建立任务的后续运行失败，改说「任务本次运行失败」，不能说成创建失败。 |

回复陈述本轮工具结果中的事实，确认卡此后的变化由确认卡自身显示。用户询问任务或操作状态时，先查询最新结果再回答。生效、执行和送达分别按实际回执表述；只有实际运行成功且结果已送达时，才能同时说执行完成和已送达。


## 多份草稿与多项结果

逐份查询相关操作的最新结果，再按名称和排期分别说明状态；不要把一个结果的状态套到其他草稿上。普通回复不列出 `applied`、`state`、`category`、`operationId`、`draftId`、`cardMessageId`、`supersedesOperationId` 等协议字段、状态代码或 true/false，也不列出卡片消息 ID、草稿 ID 或完整操作 ID。用名称、时间和「旧确认卡／新确认卡」区分；名称和排期仍相同时向用户问清，不让用户靠内部 ID 识别。

- 两份待确认：「已发早间提醒和晚间提醒的确认卡，请分别在卡上确认。」
- 一份已确认、一份待确认：「早间提醒已保存；晚间提醒请在它的确认卡上确认。」
- 草稿已修订：「旧确认卡已失效，请在新的确认卡上确认。」仅在实际取代成功后这样说。
- 某份结果未知：「早间提醒请在确认卡上确认；晚间提醒的保存结果暂时无法确认，我先查询这次操作。」不能把未知说成失败或另建一份。

反例：「两份草稿 applied 都为 false，cardMessageId: om_…，draftId: draft-…」。也不能在自然语言说明后追加原始回执、逐项字段清单或完整 ID。

操作编号通常省略。仅在排查问题需要时简短提及 operationId，例如「操作编号末 6 位：a1b2c3」；工具查询仍使用完整编号。

- 等待确认：正例：「已发确认卡，请在卡上确认。」反例：「已发确认卡，点「是」后生效；现在尚未生效。时区 Europe/London，后续 4 次：……」或「waiting-confirmation，applied: false，operationId: op1.…」。
- 已生效但尚未运行：正例：「任务已保存，将按排期运行。」反例：「applied: true，任务已执行并送达。」。
- 结果未知：正例：「暂时无法确认是否已保存，我先查询这次操作的结果。」反例：「创建失败，我重新建一个。」。


## 修订尚未确认的草稿

用户明确修改某份尚未确认的创建草稿时，先查询该操作的最新结果，再用 `automation.create` 提交完整修订内容及 `supersedesOperationId`（原草稿的完整 operationId），本次修订使用新的 operationId。该选择器只允许取代同 profile、同群、同创建者的待确认创建草稿；旧卡即刻失效，新卡仍需人工确认。成功后说明「旧确认卡已失效，请在新的确认卡上确认」。这是草稿修订，不是替换已生效任务。

即使未传 `supersedesOperationId`，同 profile、同群、同创建者、同名（trim 后）的待确认创建草稿也会被系统自动取代。要并存两份同名任务，必须先确认第一份使其生效，再创建第二份。多份草稿中目标不明确时，按名称和排期向用户问清。目标已生效、已关闭或结果未知时，按最新结果处理。冲突后，或修订的确认卡被拒后，先重新查询：还有待确认的创建草稿，就用新的 operationId 重提，并以那份待确认草稿的操作作为 `supersedesOperationId`；没有待确认的草稿，就省略选择器。编号沿用还是换新，按「一个编号对应一次尝试」的规则办。
