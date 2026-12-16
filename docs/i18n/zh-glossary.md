# Chinese glossary

Status: **pending native review** (v1.1-q, the daily screens). Keep `zh` out of `APP_EXTRA_LOCALES` in production until a native speaker has reviewed `messages/zh.json` and this list.

## Rules

- Simplified characters. Address the reader as 您.
- Full-width punctuation （，。：？！） and quotation marks “ ”. Put a space between Chinese and Latin letters or digits.
- A plural has only the `other` form, unless the sentence itself differs for one.
- Something that failed: 无法…。请重试。
- The text uses the device's own Chinese font (`:root:lang(zh)` in `src/app/globals.css`); no web font is loaded.
- Brand and technical words stay as they are: WhatsApp, Instagram, Meta, Google, Bodhinox Connect, Khaga, API, CRM, CSV, URL, OTP, UPI, STOP, START.
- Copy ICU arguments (`{count}`), tags (`<strong>`) and template tokens (`{{1}}`) exactly.
- Text sent to customers stays in English until reviewed: the AI holding message, the suggested opt-out and opt-in replies (`SettingsRedesign.consentKeywords.suggested*`) and the payment-link message (`Inbox.sendPaymentLink.defaultMessage`).

## Terms

| English | Chinese |
| --- | --- |
| Admin | 管理员 |
| Agent | 客服 |
| AI | AI |
| Alert | 提醒 |
| Appointment | 预约 |
| Assign | 分配 |
| Automation | 自动化 |
| Booking | 预订 |
| Broadcast | 群发 |
| Button | 按钮 |
| Campaign | 营销活动 |
| Channel | 渠道 |
| Chat | 对话 |
| Contact | 联系人 |
| Conversation | 对话 |
| Custom field | 自定义字段 |
| Customer | 客户 |
| Dashboard | 仪表板 |
| Email digest | 邮件摘要 |
| Flow | 流程 |
| Inbox | 收件箱 |
| Internal note | 内部备注 |
| Keyword | 关键词 |
| Label | 标记 |
| Lead / deal | 线索 |
| List | 列表 |
| Mention | 提及 |
| Needs attention | 需要关注 |
| Notification | 通知 |
| Number and date format | 数字和日期格式 |
| Opt in | 同意接收，订阅 |
| Opt out | 退订 |
| Order | 订单 |
| Owner (of the workspace) | 所有者 |
| Owner (of a contact) | 负责人 |
| Payment | 付款 |
| Pipeline | 销售管道 |
| Plan | 套餐 |
| Quick replies | 快捷回复 |
| Quiet hours | 免打扰时段 |
| Segment | 分群 |
| Settings | 设置 |
| Stage (of a lead) | 阶段 |
| Tag | 标签 |
| Teammate | 同事 |
| Template | 模板 |
| Ticket | 工单 |
| Time zone | 时区 |
| Unread | 未读 |
| Working hours | 工作时间 |
| Workspace | 工作区 |
