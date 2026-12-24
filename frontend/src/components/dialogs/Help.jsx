import React, { useState } from 'react';
import { closeDialog } from '../../store.js';
import DialogShell from './DialogShell.jsx';

/*
 * 使用说明（Help）。
 *
 * 按 Alt+H 或菜单「帮助 → 使用说明」打开。
 *
 * 为什么做成"分章节 + 左侧导航"而不是一整页长文：
 *   用户查文档通常是"我知道要做什么，但忘了怎么做"，
 *   需要快速跳到那一节。长文滚动找起来很累。
 *
 * 章节顺序按使用频率排：连会话 → 分屏 → 传文件 → 其它。
 */

const SECTIONS = [
  {
    id: 'connect',
    title: '连接会话',
    body: [
      {
        h: '第一次连接',
        p: [
          '点欢迎页的「新建会话…」，填主机地址、端口、用户名和认证方式。',
          '认证方式支持三种：密码、私钥文件、SSH Agent。',
          '保存后会话会出现在欢迎页列表里，以后双击即可连接。',
        ],
      },
      {
        h: '快速连接',
        p: [
          '按 Alt+Q 弹出快速连接框，填完直接连，不保存到列表。',
          '适合临时连一台机器、或者只想试一下能不能通。',
        ],
      },
      {
        h: '主机密钥',
        p: [
          '首次连接某台机器时会记录它的主机密钥（TOFU 机制）。',
          '如果之后密钥变了，MySSH 会拦下连接并警告 —— 那可能是中间人攻击。',
          '确认是自己换了密钥（比如重装系统）时，选「信任并重连」。',
          '已记录的密钥可以在「已知主机」里查看和删除。',
        ],
      },
    ],
  },
  {
    id: 'panes',
    title: '分屏与多窗格',
    body: [
      {
        h: '分屏',
        p: [
          'Ctrl+Shift+D：当前窗格左右分屏，新窗格在右边。',
          'Ctrl+Shift+E：当前窗格上下分屏，新窗格在下面。',
          '两个窗格会共用同一个会话（连到同一台机器）。',
        ],
      },
      {
        h: '切换窗格',
        p: [
          'Alt+1 到 Alt+9：按「从左到右、从上到下」的顺序切到第 N 个窗格。',
          '也可以用鼠标点一下目标窗格。',
          '右上角会显示序号，比如 ⬚2 表示这是第 2 个窗格。',
        ],
      },
      {
        h: '调整窗格大小',
        p: [
          '拖动两个窗格之间的分隔条。',
          '双击分隔条：两边均分。',
          '分隔条获得焦点后可以用方向键微调（按住 Shift 步长更大）。',
        ],
      },
      {
        h: '命令广播',
        p: [
          '多窗格时，每个窗格右上角有一个同步图标。点一下把该窗格加入广播。',
          '加入广播的窗格会显示绿色边框，提示"这个窗格正在同步输入"。',
          '在一个广播窗格里输入，内容会同时发到所有广播窗格。',
          '典型用法：一次给多台服务器装同一个包、改同一个配置。',
          '注意：生产环境的窗格不要加入广播，容易误操作。',
        ],
      },
      {
        h: '关闭窗格',
        p: [
          'Ctrl+W：窗格多于一个时关闭当前窗格，只剩一个时关闭整个标签页。',
          '或者点窗格右上角的 ×。',
        ],
      },
    ],
  },
  {
    id: 'files',
    title: '传文件',
    body: [
      {
        h: '上传（本地 → 远端）',
        p: [
          'Ctrl+V：在资源管理器里复制文件，然后到终端按 Ctrl+V。',
          '文件会直接传到远端 shell 的当前目录（不是写死的 /tmp）。',
          '上传完终端会显示一行「[已上传到服务器] 路径」，可以直接复制那个路径。',
          '原理：走独立 SSH session 的 stdin（cat > 文件），',
          '不依赖服务器装 SFTP 或 lrzsz，只要能连 SSH 就能用。',
        ],
      },
      {
        h: '下载（远端 → 本地）',
        p: [
          '如果服务器装了 lrzsz：直接敲 sz 文件名，走 ZMODEM 协议。',
          '如果服务器没装：敲 sz 文件名 时 MySSH 会自动改用内置下载，',
          '走 SSH 通道把文件读回来，用户不需要换命令。',
          '下载的文件默认存到系统「下载」目录，重名时自动加 (1)(2) 后缀。',
          '下载完终端会自动回到新提示符。',
        ],
      },
      {
        h: 'rz（上传）',
        p: [
          'rz 已停用 —— MySSH 的上传走 Ctrl+V 更快更稳，',
          '不依赖服务器装 lrzsz。敲 rz 时终端会提示改用 Ctrl+V。',
        ],
      },
    ],
  },
  {
    id: 'clipboard',
    title: '复制与粘贴',
    body: [
      {
        h: '复制',
        p: [
          '选中文字后按 Ctrl+C 复制；没选中时 Ctrl+C 照常发中断信号（^C）。',
          '这是终端里最符合直觉的做法：选中了想复制，没选中想打断。',
          '也可以用 Ctrl+Shift+C（不管有没有选中都复制）。',
        ],
      },
      {
        h: '粘贴',
        p: [
          'Ctrl+V：粘贴文字。剪贴板里是文件时，自动走文件上传。',
          '粘贴多行文本时会弹确认框 —— 终端把换行当回车，',
          '粘 10 行就等于执行 10 条命令，先看一眼更安全。',
        ],
      },
      {
        h: '选择即粘贴',
        p: [
          '右键点终端：如果当前有选区，会把选区内容直接打进终端。',
          '相当于 X11 的中键粘贴，不用先复制再粘贴。',
        ],
      },
    ],
  },
  {
    id: 'snippets',
    title: '命令片段',
    body: [
      {
        h: '什么是命令片段',
        p: [
          '把常用命令存起来，需要时点一下就发到当前会话。',
          '比如「重启 nginx」「看磁盘占用」「拉最新代码」。',
          'SecureCRT 的 Command Manager、Xshell 的 Quick Commands 都是这个。',
        ],
      },
      {
        h: '打开与使用',
        p: [
          'Ctrl+Shift+K 打开片段面板。',
          '左侧按分组筛选，右侧列表里双击片段即执行。',
          '「新建片段」可以填名称、命令、分组，',
          '还能选择「发送后自动回车执行」—— 关掉时只填入命令，让你先看一眼再回车。',
        ],
      },
    ],
  },
  {
    id: 'terminal',
    title: '终端操作',
    body: [
      {
        h: '查找',
        p: [
          'Ctrl+F 打开查找框，Ctrl+Shift+F 关闭。',
          '支持正则，回车跳到下一个匹配。',
        ],
      },
      {
        h: '字号',
        p: [
          'Ctrl+= 放大，Ctrl+- 缩小。',
          'Ctrl+滚轮也能调字号。',
          '字号按会话保存，不同主机可以用不同大小。',
        ],
      },
      {
        h: '会话日志',
        p: [
          'Ctrl+Shift+L 开始/停止记录当前会话的输出。',
          '日志存到数据目录的 logs 子目录，文件名带主机和时间戳。',
        ],
      },
      {
        h: '全屏',
        p: ['F11 切换全屏。'],
      },
    ],
  },
  {
    id: 'reconnect',
    title: '断线与重连',
    body: [
      {
        h: '自动重连',
        p: [
          '连接意外断开时（服务器重启、网络抖动、NAT 超时），',
          'MySSH 会自动重连，最多 5 次，间隔 1/2/4/8/15 秒。',
          '终端里会显示「[连接已断开] N 秒后自动重连（第 N/5 次）」。',
          '5 次都失败会提示你检查网络和服务器。',
          '主动断开（右键 → 断开）不会触发自动重连。',
        ],
      },
      {
        h: '手动重连',
        p: ['右键窗格 → 重新连接。'],
      },
    ],
  },
  {
    id: 'shortcuts',
    title: '快捷键总表',
    table: [
      ['Ctrl+N', '新建会话'],
      ['Alt+Q', '快速连接'],
      ['Ctrl+W', '关闭窗格 / 标签页'],
      ['Ctrl+Tab', '下一个标签页'],
      ['Ctrl+Shift+Tab', '上一个标签页'],
      ['Ctrl+1 ~ Ctrl+9', '跳到指定标签页'],
      ['Alt+1 ~ Alt+9', '切到当前标签页的第 N 个窗格'],
      ['Ctrl+Shift+D', '左右分屏'],
      ['Ctrl+Shift+E', '上下分屏'],
      ['Ctrl+C', '有选区时复制，无选区时发送中断'],
      ['Ctrl+Shift+C', '复制（总是）'],
      ['Ctrl+V', '粘贴（剪贴板是文件时上传）'],
      ['Ctrl+Shift+V', '粘贴（只粘文字）'],
      ['Ctrl+F', '查找'],
      ['Ctrl+Shift+F', '关闭查找框'],
      ['Ctrl+Shift+L', '开始 / 停止会话日志'],
      ['Ctrl+Shift+K', '命令片段'],
      ['Ctrl+Shift+P', '当前会话属性'],
      ['Ctrl+Shift+S', '保存会话列表'],
      ['Ctrl+,', '设置'],
      ['Ctrl+= / Ctrl+-', '放大 / 缩小字号'],
      ['Alt+T', '循环切换 TUI 配色'],
      ['Alt+H', '本帮助'],
      ['F11', '全屏'],
      ['Esc', '关闭对话框 / 查找框'],
    ],
  },
  {
    id: 'security',
    title: '凭据安全',
    body: [
      {
        h: '密码怎么存的',
        p: [
          '会话里的密码、私钥、passphrase 用 Windows DPAPI 加密后存盘。',
          '文件里是 dpapi: 开头的密文，不是明文。',
          'DPAPI 的密钥绑定当前 Windows 账户 —— 别的账户拿到文件也解不开。',
        ],
      },
      {
        h: '迁移注意',
        p: [
          '因为密钥绑定账户，换机器或换账户后 sessions.json 里的密码读不出来。',
          '迁移配置时需要先在原机器上把密码改成明文导出，或者重新输一遍。',
          '这是安全性和便利性的取舍 —— 明文存密码的方案没有这个麻烦，',
          '但任何人拿到文件就能登你的服务器。',
        ],
      },
    ],
  },
  {
    id: 'theme',
    title: '外观',
    body: [
      {
        h: '主题',
        p: [
          '设置里可以选：浅色、深色、跟随系统、CRT（复古绿）、TUI（终端风）。',
          'TUI 是黑底绿字、方角、等宽字体，和真实终端最接近。',
        ],
      },
      {
        h: 'TUI 配色',
        p: [
          'TUI 主题有四种配色，对应终端历史上的几种标志性单色显示：',
          '绿色磷光（P1 荧光粉，最经典）、琥珀色（P3，老式单色显示器）、',
          '青白色（现代 TUI 常用，对比度高）、灰白（极简，适合长时间阅读）。',
          '另有一套 macOS 配色：苹果系统蓝作强调色，背景用中性深灰，',
          '文字略暖，长时间看不刺眼。',
          'Alt+T 快速循环切换，也可以在设置里选。',
          '换配色只影响颜色，方角、等宽字体这些骨架不变。',
        ],
      },
      {
        h: '性能模式',
        p: [
          '打开后关掉所有动画和毛玻璃，界面响应更快。',
          '低配机器或者远程桌面场景建议开着。',
        ],
      },
    ],
  },
  {
    id: 'trouble',
    title: '常见问题',
    body: [
      {
        h: '程序启动闪退、没有任何窗口',
        p: [
          '通常是 WebView2 的数据目录残留了锁文件（上次异常退出的后果）。',
          '解决办法：删除或重命名 %APPDATA%\\MySSH\\WebView2 目录，再启动。',
        ],
      },
      {
        h: '敲 sz/rz 提示「未找到命令」',
        p: [
          '服务器没装 lrzsz。MySSH 会自动改用内置通道，不会报这个错。',
          '如果还是看到这个提示，说明检测失败，可以手动用 Ctrl+V 上传、',
          '或者在远端敲 base64 命令下载。',
        ],
      },
      {
        h: 'Alt+Tab 切回后打不了字',
        p: [
          '这是 WebView2 和 Windows 前台状态不同步导致的（已知问题）。',
          'MySSH 会检测前台窗口变化并自动恢复焦点，',
          '恢复方式是模拟一次真实鼠标点击（光标会闪一下，位置会自动还原）。',
          '如果仍然不行，用鼠标点一下终端即可。',
        ],
      },
      {
        h: '粘贴多行时弹出确认框',
        p: [
          '这是有意的保护。终端把换行当回车，粘贴 10 行会连续执行 10 条命令。',
          '确认框里会预览前 12 行，确认无误再点「粘贴并执行」。',
        ],
      },
    ],
  },
];

export default function HelpDialog({ dialog }) {
  const [active, setActive] = useState(SECTIONS[0].id);
  const close = () => closeDialog(dialog.id, true);
  const current = SECTIONS.find((s) => s.id === active) || SECTIONS[0];

  return (
    <DialogShell
      title="使用说明"
      width={760}
      onClose={close}
      closeReason={true}
      onBackdrop={close}
      footer={
        <>
          <span className="help-hint">按 Alt+H 可随时打开本说明</span>
          <button type="button" className="btn primary" onClick={close}>
            知道了
          </button>
        </>
      }
    >
      <div className="help">
        <nav className="help-nav">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`help-nav-item${s.id === active ? ' active' : ''}`}
              onClick={() => setActive(s.id)}
            >
              {s.title}
            </button>
          ))}
        </nav>

        <div className="help-body">
          <h2 className="help-title">{current.title}</h2>

          {current.table && (
            <table className="sheet-table shortcuts-table">
              <tbody>
                {current.table.map(([key, desc]) => (
                  <tr key={key}>
                    <td className="shortcut-key-cell">
                      <kbd className="shortcut-key">{key}</kbd>
                    </td>
                    <td className="shortcut-desc">{desc}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {current.body &&
            current.body.map((block) => (
              <section key={block.h} className="help-section">
                <h3 className="help-h">{block.h}</h3>
                {block.p.map((para) => (
                  <p key={para} className="help-p">
                    {para}
                  </p>
                ))}
              </section>
            ))}
        </div>
      </div>
    </DialogShell>
  );
}
