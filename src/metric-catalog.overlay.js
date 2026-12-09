/**
 * 指标目录展示覆盖层 —— gen:catalog 的第三输入（SDK yaml 推导的默认值之上，本文件优先）。
 *
 * 只放「yaml 里没有、纯前端展示」的内容：
 *   desc  中文含义文案（指标卡与字典页显示；缺省退化为 yaml description 的简短定义）
 *   card  卡片 spec 差异项（Phase 2 通用卡片消费；推导默认值见 scripts/gen-catalog.mjs）：
 *         - category   x 轴类目（Prom label 名；默认 = 非状态 required 属性 + service_name 第二位）
 *         - caption    卡内图表标题
 *         - merge      同类目多序列合并（step / substep 有多 status 序列时求均、分计进 tooltip）
 *         - dynamicCategory  value 形态专有：>1 个取值的 label 动态追加进类目（inference tokens）
 *
 * 类目排序不做配置，统一默认规则：字典序。
 *
 * 新指标可以先零条目（走推导默认值渲染通用卡），需要定稿形态再回来补差异项。
 * 注意：本文件被 scripts/gen-catalog.mjs 引用，指标名必须与 SDK yaml 的 otel_name 一致。
 */
export default {
    // ---- 工作流信号（workflow.yaml，dim=workflow）----
    'gen_ai.agent.a2at.workflow.duration': {
        desc: '工作流时长：一条工作流从启动到结束的总时长，按工作流类型与状态（completed/failed）统计，反映流程级执行效率。',
        card: { category: ['service_name'], caption: '各服务平均耗时 · ms' },
    },
    'gen_ai.agent.a2at.workflow.count': {
        desc: '工作流计数：累计执行的工作流数量，按类型与状态统计，反映工作流吞吐与成败分布。',
        card: { category: ['service_name'], caption: '各服务执行次数 · 次' },
    },
    'gen_ai.agent.a2at.step.duration': {
        desc: '工作流步骤耗时：工作流内单个步骤由负责智能体完成的耗时，用于横向对比各步骤、定位慢步骤。',
        card: {
            caption: '平均步骤耗时 · ms',
            merge: true,
        },
    },
    'gen_ai.agent.a2at.step.count': {
        desc: '工作流步骤终态次数，按 Agent 和执行状态统计。',
        card: {
            caption: '步骤执行次数 · 次',
            merge: true,
        },
    },

    // ---- A2A 协议级（a2at.yaml protocol: a2a，dim=message）----
    'gen_ai.client.operation.duration': {
        desc: 'A2A 协议操作耗时：一次 A2A 协议操作（SendMessage 发送消息、GetTask 查询任务等）从发起到响应完成的耗时，反映智能体间协作通信的效率。',
        card: {
            caption: 'A2A 操作平均耗时 · s',
        },
    },
    'gen_ai.agent.a2a.streaming.duration': {
        desc: 'A2A 流式传输耗时：流式消息（SendStreamingMessage）从开始到结束的持续时长，反映流式回传的及时性与连续性。',
        card: {
            caption: '流式调用耗时 · s',
        },
    },

    // ---- task-t 任务扩展 ----
    'gen_ai.agent.a2at.task.duration': {
        desc: '协作任务时长：一个 A2A-T 协作任务（task-t）从创建到完成的端到端处理时长，是衡量多智能体协作效率的核心指标。',
        card: {
            category: ['gen_ai_agent_a2at_task_type', 'service_name', 'gen_ai_agent_a2at_task_object'],
            caption: '任务平均耗时 · ms',
        },
    },
    'gen_ai.agent.a2at.task.count': {
        desc: '协作任务计数：累计处理的协作任务数量，按任务类型与任务对象（runId）维度累计，反映协作吞吐量。',
        card: {
            category: ['gen_ai_agent_a2at_task_type', 'service_name', 'gen_ai_agent_a2at_task_object'],
            caption: '任务执行次数 · 次',
        },
    },

    // ---- negotiation-t 谈判扩展 ----
    'gen_ai.agent.a2at.negotiation.rounds': {
        desc: '谈判轮次：一次多智能体协商（negotiation-t）达成结果所经历的轮次数，轮次越多说明达成一致的代价越高。',
        card: {
            category: ['gen_ai_agent_a2at_negotiation_id', 'service_name'],
            caption: '协商轮次 · 轮',
        },
    },
    'gen_ai.agent.a2at.negotiation.count': {
        desc: '谈判计数：累计发生的协商数量，按协商结果（accepted 达成 / rejected 拒绝等）统计，反映协商成败分布。',
        card: { caption: '协商次数 · 次' },
    },

    // ---- notification-t 通知扩展 ----
    'gen_ai.agent.a2at.notification.count': {
        desc: '通知次数：协作过程中通过 notification-t 扩展发出的通知数量，按通知主题（fault-alert 告警、progress-report 进度等）累计，反映对外通告的频率。',
        card: {
            category: ['gen_ai_agent_a2at_notification_topic', 'service_name'],
            caption: '通知发送次数 · 次',
        },
    },

    // ---- authorization-t 授权扩展 ----
    'gen_ai.agent.a2at.authorization.preauthorize.count': {
        desc: '预授权次数：操作执行前按授权策略完成的预授权检查次数，按策略操作类型（新增/修改/删除）统计，反映安全管控强度。',
        card: {
            category: ['gen_ai_agent_a2at_authorization_policy_operation_type', 'service_name'],
            caption: '预授权次数 · 次',
        },
    },
    'gen_ai.agent.a2at.authorization.preauthorize.duration': {
        desc: '预授权耗时：单次预授权策略检查的处理时长，反映授权链路对操作时延的额外开销。',
        card: {
            category: ['gen_ai_agent_a2at_authorization_policy_operation_type', 'service_name'],
            caption: '预授权耗时 · ms',
        },
    },
    'gen_ai.agent.a2at.authorization.execute.count': {
        desc: '授权执行次数：完成授权后实际执行的操作次数，与预授权次数对比可看出授权通过率。',
        card: {
            category: ['gen_ai_agent_a2at_authorization_policy_operation_type', 'service_name'],
            caption: '授权执行次数 · 次',
        },
    },

    // ---- Agent 信号（agent.yaml，dim=agent）----
    'gen_ai.agent.a2at.substep.duration': {
        desc: '子步骤耗时：智能体内部子步骤（substep）的处理时长，按智能体与执行状态（success/failed）统计，用于细粒度定位智能体内部的性能瓶颈。',
        card: {
            caption: '子步骤平均耗时 · ms',
            merge: true,
        },
    },
    'gen_ai.agent.a2at.substep.count': {
        desc: 'Agent 子步骤终态次数，按 Agent 和执行状态统计。',
        card: {
            caption: '子步骤执行次数 · 次',
            merge: true,
        },
    },
    'gen_ai.client.inference.usage.input_tokens': {
        desc: '模型调用输入 token 数；仅真实模型返回用量时记录。',
        card: {
            category: ['gen_ai_agent_name', 'service_name'],
            dynamicCategory: true,
            caption: '输入 Token 消耗 · token',
        },
    },
    'gen_ai.client.inference.usage.output_tokens': {
        desc: '模型调用输出 token 数；仅真实模型返回用量时记录。',
        card: {
            category: ['gen_ai_agent_name', 'service_name'],
            dynamicCategory: true,
            caption: '输出 Token 消耗 · token',
        },
    },
};
