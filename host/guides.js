/**
 * 新手引导页：三页可以直接躺在画布里的「说明书」。
 *
 * 为什么做成页面而不是 README：新手打开插件第一眼看到的就是画布，
 * 让他不用切窗口就能读到「接下来能干什么」。
 */

const shell = (title, kicker, body) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>
*{box-sizing:border-box}
body{margin:0;padding:22px 26px;background:#fbfbfc;color:#111113;
  font:14px/1.75 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.kicker{font:11px/1 ui-monospace,Consolas,monospace;letter-spacing:.18em;color:#8b8b91;text-transform:uppercase}
h1{margin:10px 0 6px;font-size:26px;letter-spacing:-.02em}
h2{margin:22px 0 6px;font-size:14px;letter-spacing:.02em}
p{margin:6px 0;color:#3f3f46}
code{font:12px/1.5 ui-monospace,Consolas,monospace;background:#f0f0f2;padding:1px 5px;border-radius:5px}
ul{margin:6px 0 0;padding-left:18px;color:#3f3f46}
li{margin:3px 0}
.tip{margin-top:18px;padding:10px 12px;border-left:3px solid #111113;background:#f4f4f5;color:#52525b;font-size:13px}
</style></head><body>
<div class="kicker">${kicker}</div>
<h1>${title}</h1>
${body}
</body></html>`;

export const GUIDE_PAGES = [
  {
    name: '引导 · 开始',
    html: shell(
      '这是一张可以随便捏的画布',
      'dsh-grid-ui · 00 / start',
      `<p>整个界面被切成 200×200 的格子。每个窗口用四个坐标描述位置和大小：</p>
<ul>
  <li><code>gridX1, gridY1</code> 左上角，<code>gridX2, gridY2</code> 右下角，取值 0–200</li>
  <li>所以 <code>grid (0,0) → (100,100)</code> 就是左上半屏，<code>(0,0) → (200,200)</code> 是整屏</li>
</ul>
<h2>你会用到的四件事</h2>
<ul>
  <li><b>悬浮球</b>：左上那颗圆点，点一下在「DSH 原生界面」和「自定义画布」之间切换；按住可以拖到任何地方</li>
  <li><b>页</b>：球上还有 ▲ ▼ ＋ 🗑 ⚙ —— 翻页、新建页、删页、打开插件设置</li>
  <li><b>窗口</b>：每个窗口都是一段独立 HTML，可以随便写样式、跑脚本、嵌入网址、调本地文件</li>
  <li><b>快捷键</b>：<code>Ctrl+Shift+R</code> 回原生界面 · <code>Ctrl+Shift+H</code> 收起/取出悬浮球 · <code>Ctrl+Shift+M</code> 沉浸模式</li>
</ul>
<div class="tip">想让 AI 加东西，直接在对话里说「在第 2 页上半屏放一个能看 B 站热门的窗口」就行 —— 它会调 <code>create_ui_window</code> 现做。</div>`
    )
  },
  {
    name: '引导 · Vibe Coding',
    html: shell(
      '用说话的方式写界面',
      'dsh-grid-ui · 01 / vibe coding',
      `<p>这个插件的存在意义只有一句话：<b>你不用会前端，也能长出一个只属于你的工作台。</b></p>
<h2>怎么开口</h2>
<ul>
  <li>说「要什么」比说「怎么做」有用：<i>「左半边放一个待办清单，右边放我今天的日程」</i></li>
  <li>不满意就继续提：<i>「太挤了，把上面那排拉高一点」</i></li>
  <li>一次只改一件事，改完立刻能看到效果 —— 这就是它的优势</li>
</ul>
<h2>能长成什么样</h2>
<ul>
  <li>把常看的网页（B 站、文档、后台）摊在画布上，比来回切标签页快得多</li>
  <li>给自己做一个仪表盘：token 用量、账单、今日进度、实时输出</li>
  <li>把重复的对话变成按钮：点一下就替你发一段固定提示词</li>
</ul>
<div class="tip">画布上的页面可以反过来控制 DSH：切模型、调思考强度、改权限、发消息、截屏、读本地文件 —— 都是用 <code>dsh.*</code> 调的。</div>`
    )
  },
  {
    name: '引导 · Computer Use',
    html: shell(
      '让它替你点鼠标',
      'dsh-grid-ui · 02 / computer use',
      `<p>画布上的窗口不光能显示东西，也能<b>动手</b>。给 AI 配上 Computer Use 之后，它可以：</p>
<ul>
  <li>在真实窗口里点按钮、拖滑块、输入文字（真鼠标事件，不是模拟）</li>
  <li>截图看懂当前屏幕，再决定下一步</li>
  <li>把这一串动作组合成自动流程，例如「每天把投稿页填好」</li>
</ul>
<h2>安全线</h2>
<p>正因为能动手，插件才加了「安全审批」三档：</p>
<ul>
  <li><b>关闭</b>：页面改模型 / 思考强度 / 权限直接生效</li>
  <li><b>自动检测</b>：动作前 1 秒内你点过鼠标就放行（用硬件鼠标更准）</li>
  <li><b>开启</b>：一律弹卡片，你点「允许」才执行；还能设审批密码</li>
</ul>
<div class="tip">悬浮球 → ⚙ → 可以选「信任的鼠标」：只有那只鼠标的真实点击才算「你在动手」，脚本伪造的点击进不来。</div>`
    )
  }
];
