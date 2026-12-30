/* 大杂烩 · 歌词关键词特效引擎
   当正在唱的歌词行命中关键词时，全屏叠加对应的程序化动画（单独 Canvas，不挡任何点击）。
   ── 想加词：往 RULES 里对应 fx 的 words 数组里加即可（同一行命中多个时取“词更长”的那条）。
   ── 想加新特效：在 FX 里加 { dur, label, init(w,h), draw(ctx,s,t,dt,a,w,h) }，
      再在 RULES 里加 { fx:'名字', words:[...] }，顶部「✦ 特效」菜单会自动多出预览按钮。 */
(function () {
  'use strict';

  const TAU = Math.PI * 2;
  const rand = (a, b) => a + Math.random() * (b - a);
  const pick = arr => arr[(Math.random() * arr.length) | 0];

  /* ---------- 关键词规则（按“命中词长度”决胜，同长取靠前规则） ---------- */
  const RULES = [
    { fx: 'sunset',    words: ['日落', '落日', '黄昏', '夕阳', '晚霞', '余晖', '斜阳', '暮色', '夕照'] },
    { fx: 'sunrise',   words: ['日出', '破晓', '黎明', '清晨', '朝阳', '晨曦', '旭日', '天亮', '朝阳升起'] },
    { fx: 'moon',      words: ['月光', '月亮', '明月', '月色', '月牙', '弯月', '满月', '月圆', '月下', '月儿', '望月', '明月光'] },
    { fx: 'stars',     words: ['星空', '繁星', '银河', '流星', '星星', '星辰', '星光', '夜空', '满天星', '星河'] },
    { fx: 'sea',       words: ['大海', '海边', '海浪', '浪涛', '浪花', '海滩', '海岸', '海风', '海水', '海洋', '海底', '海面', '海上', '海天', '碧海', '海角', '人海', '听海', '看海', '云海', '潮水', '潮汐', '沙滩'] },
    { fx: 'rain',      words: ['雨'] },
    { fx: 'snow',      words: ['雪'] },
    { fx: 'sakura',    words: ['樱花', '花瓣', '桃花', '落花', '花开', '鲜花', '玫瑰', '花朵', '花落', '花海', '花'] },
    { fx: 'autumn',    words: ['枫叶', '落叶', '秋天', '秋叶', '秋意', '一叶知秋', '红叶'] },
    { fx: 'wind',      words: ['微风', '清风', '秋风', '春风', '风吹', '风中', '风里', '大风', '晚风', '寒风', '随风', '风儿', '风'] },
    { fx: 'fire',      words: ['火焰', '篝火', '烈火', '火花', '燃烧', '炽热', '火'] },
    { fx: 'fireworks', words: ['烟花', '烟火', '礼花', '花火'] },
    { fx: 'city',      words: ['城市', '霓虹', '灯火', '夜景', '街灯', '路灯', '高楼', '大厦', '都市', '车水马龙', '万家灯火', '不夜城', '街道', '街头'] },
    { fx: 'heart',     words: ['心跳', '心动', '恋爱', '告白', '怦然', '爱你', '喜欢你', '我爱你'] },
    { fx: 'fireflies', words: ['萤火虫', '萤火', '萤'] },
    { fx: 'lightning', words: ['闪电', '打雷', '雷声', '雷鸣', '雷电', '雷雨', '霹雳'] }
  ];

  /* ---------- 单曲专属脚本：按歌曲 + 歌词行/前奏精确触发（优先于关键词匹配） ----------
     cue 字段：
       at:'intro'  → 前奏：start=进入歌曲后多少秒触发，dur=持续秒数
       at:'line'   → 唱到含 match 的歌词行（nth=第几次出现，从 1 数）后 delay 秒触发
     时间拟合自实际音频的停顿位置，例如：
       周杰伦《听见下雨的声音》前奏 0~13.4s 下小雨；第二段“终于听见”后停顿约 3:41.0 起大雨；
       孙燕姿《雨天》bridge 段“你能体谅”后停顿约 2:49.6 起小雨。 */
  const SCRIPTS = [
    {
      title: '听见下雨的声音', artist: '周杰伦',
      cues: [
        { at: 'intro', start: 0.5, fx: 'rain', dur: 13.0 },
        { at: 'line', match: '终于听见', nth: 2, delay: 2.60, fx: 'rainHeavy', dur: 10.5 }
      ]
    },
    {
      title: '雨天', artist: '孙燕姿',
      cues: [
        { at: 'line', match: '你能体谅', nth: 3, delay: 2.25, fx: 'rain', dur: 9.5 }
      ]
    }
  ];

  /* ---------- 制作人员 / 版权信息行识别 ----------
     很多 .lrc 会在开头（甚至结尾）写入「作词 : xxx」「出品 : 上海…」「制作人 : 王海洋」等元信息，
     这些不是歌词内容，不能拿来做特效关键词匹配（否则「上海 / 王海洋」会把海浪特效叫出来）。 */
  const CREDIT_ROLES = [
    '作词', '作曲', '填词', '编曲', '词曲', '制作人', '制作', '监制', '总监制', '总制作人',
    '出品人', '出品', '发行', '出版', '特别鸣谢', '鸣谢',
    '混音师', '混音工程师', '混音助理', '混音室', '混音',
    '母带工程师', '母带后期处理', '母带后期', '母带制作', '母带处理', '母带', '后期制作', '后期',
    '录音师', '录音棚', '录音室', '录音工程师', '录音助理', '录音', '人声录音', '人声编辑',
    '配唱制作人', '配唱制作', '配唱编写', '配唱', '和声编写', '和声设计', '和声', '伴唱', '合唱指导', '合唱',
    '吉他', '木吉他', '电吉他', '低音吉他', '贝斯', '架子鼓', '鼓', '键盘', '钢琴',
    '弦乐编写', '弦乐录音', '弦乐', '小提琴', '大提琴', '中提琴', '合成器', '编程',
    '制作助理', '制作统筹', '制作协力', '制作发行', '制作企划', '企划制作', '企划统筹', '企划', '策划', '统筹',
    '宣发', '宣传', '营销', '推广', '版权运营', '版权管理', '版权', '授权',
    '出品公司', '发行公司', '制作公司', '唱片公司', '经纪公司', '工作室', '演唱', '原唱', '翻唱', '监唱',
    '视觉', '美术设计', '平面设计', '设计', '摄影', '造型', '艺术总监', '创意总监', '总策划', '总制作', '母带版权',
    '词', '曲', '编', '监', '唱', 'OP', 'SP', 'A&R',
    'producer', 'produced by', 'co-producer', 'executive producer', 'vocal producer', 'lyricist', 'composer',
    'arranger', 'arrangement', 'mixing', 'mix', 'mixing engineer', 'mastering', 'master', 'mastering engineer',
    'mastering producer', 'recorded by', 'recording', 'recording engineer', 'vocal', 'vocals', 'backing vocal',
    'backing vocals', 'background vocal', 'background vocals', 'chorus', 'guitar', 'guitars', 'bass', 'drums', 'drum',
    'piano', 'keys', 'keyboard', 'keyboards', 'strings', 'synth', 'synthesizer', 'synthesizers', 'programming',
    'program', 'programs', 'written by', 'music by', 'lyrics by', 'art direction', 'design', 'photography',
    'styling', 'makeup', 'hair', 'studio', 'studios', 'label', 'publishing', 'management', 'supporting'
  ];
  const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const CREDIT_ROLE_RE = new RegExp('(?:' + CREDIT_ROLES.slice().sort((a, b) => b.length - a.length).map(escRe).join('|') + ')', 'i');
  // 无冒号写法（如「配唱制作 许环良」）只认多字角色名，且要求整行没有句子标点，避免把「曲折辗转…」当制作人
  const CREDIT_START_RE = new RegExp('^(?:' + CREDIT_ROLES.filter(r => r.length >= 2 && !/^(op|sp)$/i.test(r))
    .sort((a, b) => b.length - a.length).map(escRe).join('|') + ')[ \\t]+\\S', 'i');
  const CREDIT_EXTRA_RE = /未经.{0,12}(?:许可|授权)|版权所有|翻唱翻录|著作权|翻版必究/;

  function isCreditLine(text) {
    const raw = String(text || '').trim();
    if (!raw) return true;
    // 去掉整行包裹的括号/引号后再判断，兼容「（制作人：xxx）」这类写法
    const s = raw.replace(/^[（(\[【「『《'"“]+/, '').replace(/[）)\]】」』》'"”。.!！]+$/, '').trim();
    const m = s.match(/^([^:：]{1,80})[:：]/);
    if (m && CREDIT_ROLE_RE.test(m[1])) return true;
    if (CREDIT_START_RE.test(s) && !/[，。！？,!?；;]/.test(s)) return true;
    return CREDIT_EXTRA_RE.test(s);
  }

  /* ---------- 渐变铺底小工具 ---------- */
  function tint(ctx, a, stops, w, h) {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    for (const [p, c] of stops) g.addColorStop(p, c);
    ctx.globalAlpha = a; ctx.fillStyle = g; ctx.fillRect(0, 0, w, h); ctx.globalAlpha = 1;
  }

  /* ---------- 闪电绘制辅助 ---------- */
  // 中点位移法生成自然折线（起点→终点）：depth 越高越细碎，sway 为首层最大横向摆幅（px）
  function boltPath(x0, y0, x1, y1, depth, sway) {
    let pts = [[x0, y0], [x1, y1]], amp = sway;
    for (let d = 0; d < depth; d++) {
      const next = [pts[0]];
      for (let i = 0; i < pts.length - 1; i++) {
        const a0 = pts[i], b0 = pts[i + 1];
        next.push([(a0[0] + b0[0]) / 2 + rand(-amp, amp), (a0[1] + b0[1]) / 2 + rand(-amp, amp) * 0.15]);
        next.push(b0);
      }
      pts = next; amp *= 0.56;
    }
    return pts;
  }
  // 多层描边画一条闪电：外晕 → 蓝光辉 → 白亮芯
  function drawBolt(ctx, pts, width, alpha, a, core) {
    if (alpha <= 0.003) return;
    const trace = () => {
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
    };
    ctx.save();
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    trace(); ctx.lineWidth = width * 7.5; ctx.strokeStyle = 'rgba(104,142,255,1)';
    ctx.globalAlpha = a * alpha * 0.10; ctx.stroke();
    trace(); ctx.lineWidth = width * 3.4; ctx.strokeStyle = 'rgba(140,178,255,1)';
    ctx.globalAlpha = a * alpha * 0.22; ctx.stroke();
    if (core) { ctx.shadowColor = 'rgba(150,190,255,0.95)'; ctx.shadowBlur = 26; }
    trace(); ctx.lineWidth = width; ctx.strokeStyle = 'rgba(214,230,255,1)';
    ctx.globalAlpha = a * alpha * 0.92; ctx.stroke();
    ctx.shadowBlur = 0; ctx.shadowColor = 'transparent';
    trace(); ctx.lineWidth = Math.max(0.65, width * 0.4); ctx.strokeStyle = '#fff';
    ctx.globalAlpha = a * alpha; ctx.stroke();
    ctx.restore();
  }

  /* ---------- 特效库 ---------- */
  const FX = {

    /* 落日：太阳缓缓沉入地平线 + 水面波光 + 晚霞 */
    sunset: {
      dur: 9, label: '日落',
      init(w, h) {
        return {
          sx: w * rand(0.38, 0.62),
          clouds: Array.from({ length: 8 }, () => ({
            x: rand(-0.2, 1.1), y: rand(0.08, 0.50), w: rand(0.16, 0.40),
            h: rand(0.02, 0.055), sp: rand(0.006, 0.018), a: rand(0.10, 0.26)
          })),
          glints: Array.from({ length: 32 }, () => ({
            x: rand(-0.30, 0.30), y: rand(0.02, 0.98), ph: rand(0, TAU),
            sp: rand(1.4, 3.2), w: rand(0.5, 1.3)
          }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        const hy = h * 0.70;
        tint(ctx, a, [[0, 'rgba(46,18,74,0.55)'], [0.40, 'rgba(186,62,70,0.42)'], [0.70, 'rgba(255,132,58,0.46)'], [1, 'rgba(255,196,96,0.34)']], w, h);
        const p = Math.min(1, t / 8.6);
        const sy = h * (0.30 + 0.40 * p);           // 太阳从 0.30h 沉到 0.70h
        const R = Math.min(w, h) * 0.16;
        let g = ctx.createRadialGradient(s.sx, sy, R * 0.15, s.sx, sy, R * 4.4);
        g.addColorStop(0, 'rgba(255,228,140,0.80)');
        g.addColorStop(0.30, 'rgba(255,156,66,0.36)');
        g.addColorStop(0.65, 'rgba(255,110,70,0.12)');
        g.addColorStop(1, 'rgba(255,100,60,0)');
        ctx.globalAlpha = a; ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
        ctx.save(); ctx.beginPath(); ctx.rect(0, 0, w, hy); ctx.clip();
        const sg = ctx.createRadialGradient(s.sx - R * 0.22, sy - R * 0.28, R * 0.08, s.sx, sy, R);
        sg.addColorStop(0, 'rgba(255,250,220,0.98)');
        sg.addColorStop(0.5, 'rgba(255,212,104,0.97)');
        sg.addColorStop(1, 'rgba(255,124,56,0.93)');
        ctx.globalAlpha = a; ctx.fillStyle = sg;
        ctx.beginPath(); ctx.arc(s.sx, sy, R, 0, TAU); ctx.fill();
        ctx.restore();
        for (const c of s.clouds) {
          c.x += c.sp * dt; if (c.x > 1.3) c.x = -0.3;
          const cw = c.w * w;
          const cg = ctx.createRadialGradient(c.x * w, c.y * h, 0, c.x * w, c.y * h, cw);
          cg.addColorStop(0, `rgba(255,178,126,${c.a})`);
          cg.addColorStop(0.55, `rgba(206,96,110,${c.a * 0.55})`);
          cg.addColorStop(1, 'rgba(120,60,110,0)');
          ctx.globalAlpha = a; ctx.fillStyle = cg;
          ctx.beginPath(); ctx.ellipse(c.x * w, c.y * h, cw, c.h * h * 2.2, 0, 0, TAU); ctx.fill();
        }
        const wg = ctx.createLinearGradient(0, hy, 0, h);
        wg.addColorStop(0, 'rgba(255,150,70,0.30)');
        wg.addColorStop(1, 'rgba(40,16,60,0.48)');
        ctx.globalAlpha = a; ctx.fillStyle = wg; ctx.fillRect(0, hy, w, h - hy);
        ctx.save(); ctx.beginPath(); ctx.rect(0, hy, w, h - hy); ctx.clip();
        for (const gl of s.glints) {
          const wave = 0.5 + 0.5 * Math.sin(t * gl.sp + gl.ph);
          const gy = hy + 4 + gl.y * (h - hy);
          const gw = R * gl.w * (0.35 + 1.5 * gl.y) * (0.4 + 0.6 * wave);
          ctx.globalAlpha = a * (0.08 + 0.32 * wave);
          ctx.fillStyle = 'rgba(255,220,140,1)';
          ctx.beginPath(); ctx.ellipse(s.sx + gl.x * w * (0.5 + 0.5 * gl.y), gy, gw, 2.4, 0, 0, TAU); ctx.fill();
        }
        ctx.restore();
        const hg = ctx.createLinearGradient(0, hy - 2, 0, hy + 34);
        hg.addColorStop(0, 'rgba(255,232,170,0.60)'); hg.addColorStop(1, 'rgba(255,150,80,0)');
        ctx.globalAlpha = a; ctx.fillStyle = hg; ctx.fillRect(0, hy - 2, w, 36);
        ctx.globalAlpha = 1;
      }
    },

    /* 月光：大月亮 + 环形山 + 流云遮月 + 星点 */
    moon: {
      dur: 9, label: '月光',
      init(w, h) {
        return {
          stars: Array.from({ length: 110 }, () => ({ x: Math.random(), y: Math.random() * 0.85, r: rand(0.4, 1.5), ph: rand(0, TAU), sp: rand(0.8, 2.6), a: rand(0.3, 0.9) })),
          clouds: Array.from({ length: 6 }, () => ({ x: rand(-0.2, 1.2), y: rand(0.10, 0.55), w: rand(0.14, 0.34), h: rand(0.022, 0.05), sp: rand(0.01, 0.03), a: rand(0.25, 0.5) })),
          craters: Array.from({ length: 6 }, () => ({ dx: rand(-0.55, 0.55), dy: rand(-0.55, 0.55), r: rand(0.06, 0.17) }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(6,12,38,0.62)'], [0.6, 'rgba(10,22,58,0.48)'], [1, 'rgba(16,34,74,0.38)']], w, h);
        for (const st of s.stars) {
          ctx.globalAlpha = a * st.a * (0.35 + 0.65 * Math.abs(Math.sin(t * st.sp + st.ph)));
          ctx.fillStyle = '#fff';
          ctx.beginPath(); ctx.arc(st.x * w, st.y * h, st.r, 0, TAU); ctx.fill();
        }
        const mx = w * 0.70, my = h * 0.26, R = Math.min(w, h) * 0.115;
        let g = ctx.createRadialGradient(mx, my, R * 0.6, mx, my, R * 3.4);
        g.addColorStop(0, 'rgba(210,225,255,0.45)');
        g.addColorStop(0.35, 'rgba(160,190,255,0.18)');
        g.addColorStop(1, 'rgba(120,160,255,0)');
        ctx.globalAlpha = a * (0.85 + 0.15 * Math.sin(t * 1.6));
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(mx, my, R * 3.4, 0, TAU); ctx.fill();
        const mg = ctx.createRadialGradient(mx - R * 0.3, my - R * 0.3, R * 0.1, mx, my, R);
        mg.addColorStop(0, '#fffdf2'); mg.addColorStop(0.7, '#f6eccb'); mg.addColorStop(1, '#d9c99a');
        ctx.globalAlpha = a; ctx.fillStyle = mg;
        ctx.beginPath(); ctx.arc(mx, my, R, 0, TAU); ctx.fill();
        ctx.save(); ctx.beginPath(); ctx.arc(mx, my, R, 0, TAU); ctx.clip();
        ctx.fillStyle = 'rgba(150,130,90,0.22)';
        for (const c of s.craters) { ctx.beginPath(); ctx.arc(mx + c.dx * R, my + c.dy * R, c.r * R, 0, TAU); ctx.fill(); }
        ctx.restore();
        for (const c of s.clouds) {
          c.x += c.sp * dt; if (c.x > 1.3) c.x = -0.3;
          const cw = c.w * w;
          const cg = ctx.createRadialGradient(c.x * w, c.y * h, 0, c.x * w, c.y * h, cw);
          cg.addColorStop(0, `rgba(150,168,215,${c.a})`);
          cg.addColorStop(0.6, `rgba(90,110,170,${c.a * 0.5})`);
          cg.addColorStop(1, 'rgba(60,80,140,0)');
          ctx.globalAlpha = a; ctx.fillStyle = cg;
          ctx.beginPath(); ctx.ellipse(c.x * w, c.y * h, cw, c.h * h * 2.4, 0, 0, TAU); ctx.fill();
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 星空：银河斜带 + 闪烁星 + 十字亮星 + 流星 */
    stars: {
      dur: 9, label: '星空',
      init(w, h) {
        return {
          stars: Array.from({ length: 260 }, () => ({
            x: Math.random() * w, y: Math.random() * h,
            r: Math.pow(Math.random(), 2.2) * 1.9 + 0.35,
            tw: rand(0.5, 2.8), ph: rand(0, TAU), a: rand(0.35, 1),
            c: pick(['255,255,255', '205,222,255', '255,238,205', '255,214,228'])
          })),
          big: Array.from({ length: 12 }, () => ({ x: Math.random() * w, y: Math.random() * h * 0.9, r: rand(1.6, 2.6), ph: rand(0, TAU), sp: rand(0.8, 1.8) })),
          shoots: [], next: 0.9
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(4,8,26,0.68)'], [0.55, 'rgba(10,18,48,0.52)'], [1, 'rgba(18,28,66,0.42)']], w, h);
        ctx.save();
        ctx.translate(w * 0.5, h * 0.45); ctx.rotate(-0.42);
        const bg = ctx.createLinearGradient(0, -h * 0.26, 0, h * 0.26);
        bg.addColorStop(0, 'rgba(120,140,255,0)');
        bg.addColorStop(0.5, 'rgba(150,160,255,0.10)');
        bg.addColorStop(1, 'rgba(120,140,255,0)');
        ctx.globalAlpha = a; ctx.fillStyle = bg; ctx.fillRect(-w, -h * 0.26, w * 2, h * 0.52);
        ctx.restore();
        for (const st of s.stars) {
          ctx.globalAlpha = a * st.a * (0.35 + 0.65 * Math.abs(Math.sin(t * st.tw + st.ph)));
          ctx.fillStyle = `rgb(${st.c})`;
          ctx.beginPath(); ctx.arc(st.x, st.y, st.r, 0, TAU); ctx.fill();
        }
        for (const b of s.big) {
          const k = 0.5 + 0.5 * Math.sin(t * b.sp + b.ph);
          ctx.globalAlpha = a * (0.35 + 0.65 * k);
          ctx.fillStyle = '#fff';
          ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, TAU); ctx.fill();
          const L = b.r * 5 * (0.7 + 0.5 * k);
          const lg = ctx.createLinearGradient(b.x - L, b.y, b.x + L, b.y);
          lg.addColorStop(0, 'rgba(255,255,255,0)'); lg.addColorStop(0.5, 'rgba(255,255,255,0.75)'); lg.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.strokeStyle = lg; ctx.lineWidth = 1.1;
          ctx.beginPath(); ctx.moveTo(b.x - L, b.y); ctx.lineTo(b.x + L, b.y); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(b.x, b.y - L * 0.8); ctx.lineTo(b.x, b.y + L * 0.8); ctx.stroke();
        }
        if (t > s.next && s.shoots.length < 2) {
          s.shoots.push({ t0: t, x: rand(0.2, 0.9) * w, y: rand(0.04, 0.34) * h, vx: -rand(0.55, 0.95) * w, vy: rand(0.20, 0.36) * h, dur: rand(0.55, 0.8) });
          s.next = t + rand(1.3, 2.6);
        }
        for (let i = s.shoots.length - 1; i >= 0; i--) {
          const sh = s.shoots[i];
          const p = (t - sh.t0) / sh.dur;
          if (p > 1) { s.shoots.splice(i, 1); continue; }
          const hx = sh.x + sh.vx * p, hyy = sh.y + sh.vy * p;
          const tx = hx - sh.vx * 0.22, ty = hyy - sh.vy * 0.22;
          const tg = ctx.createLinearGradient(tx, ty, hx, hyy);
          tg.addColorStop(0, 'rgba(255,255,255,0)'); tg.addColorStop(1, 'rgba(255,255,255,0.95)');
          ctx.globalAlpha = a * Math.sin(Math.PI * p);
          ctx.strokeStyle = tg; ctx.lineWidth = 2.2; ctx.lineCap = 'round';
          ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(hx, hyy); ctx.stroke();
          ctx.fillStyle = '#fff';
          ctx.beginPath(); ctx.arc(hx, hyy, 1.8, 0, TAU); ctx.fill();
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 海浪：月夜海面 —— 星月夜空 + 薄云 + 五层透视涌浪 + 月光鳞波 + 浪尖白沫 */
    sea: {
      dur: 9, label: '海浪',
      init(w, h) {
        const horizon = h * 0.555;
        const moon = { x: w * rand(0.32, 0.68), y: horizon * rand(0.24, 0.40), r: Math.min(w, h) * 0.042 };
        const stars = Array.from({ length: 56 }, () => ({
          x: Math.random() * w, y: rand(0, horizon * 0.8),
          r: rand(0.5, 1.4), ph: rand(0, TAU), sp: rand(0.6, 2.2), a: rand(0.25, 0.8)
        }));
        const clouds = Array.from({ length: 6 }, () => ({
          x: rand(-0.15, 1.15), y: rand(horizon * 0.18, horizon * 0.76),
          rx: rand(0.10, 0.20) * w, ry: rand(0.032, 0.060) * h,
          sp: rand(0.004, 0.011) * (Math.random() < 0.5 ? -1 : 1), a: rand(0.08, 0.17)
        }));
        const NL = 5, layers = [];
        for (let i = 0; i < NL; i++) {
          const k = i / (NL - 1);                 // 0 远 → 1 近
          const depth = Math.pow(k, 1.45);        // 越近层间距越大，形成透视
          layers.push({
            k,
            base: horizon + (h - horizon) * (0.035 + depth * 0.84),
            amp: (h - horizon) * (0.035 + depth * 0.125),
            len: w / (3.3 - k * 2.0),              // 远处波长短而密，近处波长长而缓
            sp: 0.42 + k * 0.30,
            ph: rand(0, TAU),
            cTop: `rgba(${Math.round(88 - k * 58)},${Math.round(134 - k * 72)},${Math.round(198 - k * 74)},0.86)`,
            cBot: `rgba(${Math.round(20 - k * 14)},${Math.round(48 - k * 30)},${Math.round(108 - k * 48)},0.90)`,
            hi: 0.5 - k * 0.22,
            glint: Array.from({ length: 22 }, () => ({
              g: (Math.random() + Math.random() + Math.random() - 1.5) / 1.5,   // 近高斯，集中在月光下方
              ph: rand(0, TAU), sp: rand(1.2, 3.0), len: rand(0.5, 1.5), a: rand(0.35, 0.9)
            })),
            foam: Array.from({ length: 26 }, () => ({
              x: Math.random(), len: rand(0.4, 1.0), sp: rand(0.8, 1.6), ph: rand(0, TAU), dr: rand(0.006, 0.018)
            }))
          });
        }
        return { horizon, moon, stars, clouds, layers };
      },
      draw(ctx, s, t, dt, a, w, h) {
        const hy = s.horizon, m = s.moon;
        /* 夜空 */
        const sky = ctx.createLinearGradient(0, 0, 0, hy);
        sky.addColorStop(0, 'rgba(7,12,36,0.90)');
        sky.addColorStop(0.55, 'rgba(15,28,72,0.86)');
        sky.addColorStop(0.88, 'rgba(48,60,122,0.84)');
        sky.addColorStop(1, 'rgba(136,106,142,0.78)');
        ctx.globalAlpha = a; ctx.fillStyle = sky; ctx.fillRect(0, 0, w, hy + 1);
        for (const st of s.stars) {
          ctx.globalAlpha = a * st.a * (0.35 + 0.65 * Math.abs(Math.sin(t * st.sp + st.ph)));
          ctx.fillStyle = '#fff';
          ctx.beginPath(); ctx.arc(st.x, st.y, st.r, 0, TAU); ctx.fill();
        }
        for (const c of s.clouds) {
          c.x += c.sp * dt; if (c.x > 1.3) c.x = -0.3; else if (c.x < -0.3) c.x = 1.3;
          ctx.save(); ctx.translate(c.x * w, c.y); ctx.scale(1, c.ry / c.rx);
          const cg = ctx.createRadialGradient(0, 0, 0, 0, 0, c.rx);
          cg.addColorStop(0, `rgba(140,154,214,${c.a})`);
          cg.addColorStop(0.55, `rgba(88,102,164,${c.a * 0.55})`);
          cg.addColorStop(1, 'rgba(44,54,108,0)');
          ctx.globalAlpha = a; ctx.fillStyle = cg;
          ctx.beginPath(); ctx.arc(0, 0, c.rx, 0, TAU); ctx.fill(); ctx.restore();
        }
        /* 月亮与光晕 */
        const halo = ctx.createRadialGradient(m.x, m.y, m.r * 0.4, m.x, m.y, m.r * 6.5);
        halo.addColorStop(0, 'rgba(196,212,255,0.34)');
        halo.addColorStop(0.35, 'rgba(150,178,255,0.13)');
        halo.addColorStop(1, 'rgba(110,140,255,0)');
        ctx.globalAlpha = a * (0.88 + 0.12 * Math.sin(t * 1.1));
        ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(m.x, m.y, m.r * 6.5, 0, TAU); ctx.fill();
        const mk = ctx.createRadialGradient(m.x - m.r * 0.4, m.y - m.r * 0.4, m.r * 0.05, m.x, m.y, m.r);
        mk.addColorStop(0, '#f7faff'); mk.addColorStop(0.55, '#dfe8fb'); mk.addColorStop(1, '#aebbd8');
        ctx.globalAlpha = a; ctx.fillStyle = mk;
        ctx.beginPath(); ctx.arc(m.x, m.y, m.r, 0, TAU); ctx.fill();
        ctx.save(); ctx.beginPath(); ctx.arc(m.x, m.y, m.r, 0, TAU); ctx.clip();
        for (const [dx, dy, rr, aa] of [[-0.30, -0.10, 0.32, 0.15], [0.22, 0.26, 0.28, 0.13], [0.10, -0.40, 0.22, 0.11], [-0.12, 0.34, 0.24, 0.10]]) {
          const mar = ctx.createRadialGradient(m.x + dx * m.r, m.y + dy * m.r, 0, m.x + dx * m.r, m.y + dy * m.r, rr * m.r);
          mar.addColorStop(0, `rgba(108,130,180,${aa})`); mar.addColorStop(1, 'rgba(108,130,180,0)');
          ctx.fillStyle = mar;
          ctx.beginPath(); ctx.arc(m.x + dx * m.r, m.y + dy * m.r, rr * m.r, 0, TAU); ctx.fill();
        }
        ctx.restore();
        /* 海面底色 */
        const seaG = ctx.createLinearGradient(0, hy, 0, h);
        seaG.addColorStop(0, 'rgba(54,88,154,0.86)');
        seaG.addColorStop(0.25, 'rgba(24,58,118,0.88)');
        seaG.addColorStop(1, 'rgba(5,20,56,0.92)');
        ctx.globalAlpha = a; ctx.fillStyle = seaG; ctx.fillRect(0, hy, w, h - hy);
        /* 涌浪 */
        const waveY = (L, x) => {
          const p = x / L.len * TAU - t * L.sp + L.ph;
          return L.base - (Math.sin(p) * 0.64 + Math.sin(p * 2.0 + 1.4) * 0.22
            + Math.sin(p * 0.52 + t * 0.4 + L.ph) * 0.14) * L.amp;
        };
        const STEP = 6;
        for (const L of s.layers) {
          ctx.beginPath();
          ctx.moveTo(-4, h + 4);
          for (let x = -4; x <= w + 4; x += STEP) ctx.lineTo(x, waveY(L, x));
          ctx.lineTo(w + 4, h + 4); ctx.closePath();
          const fg = ctx.createLinearGradient(0, L.base - L.amp * 1.35, 0, Math.min(h, L.base + Math.max(70, (h - L.base) * 0.7)));
          fg.addColorStop(0, L.cTop);
          fg.addColorStop(0.5, L.cBot);
          fg.addColorStop(1, 'rgba(4,14,40,0.92)');
          ctx.globalAlpha = a; ctx.fillStyle = fg; ctx.fill();
          /* 浪脊高光 */
          ctx.beginPath();
          for (let x = -4; x <= w + 4; x += STEP) { const y = waveY(L, x); if (x === -4) ctx.moveTo(x, y); else ctx.lineTo(x, y); }
          ctx.strokeStyle = 'rgba(198,228,255,1)';
          ctx.globalAlpha = a * L.hi * 0.12; ctx.lineWidth = 4.5; ctx.stroke();
          ctx.globalAlpha = a * L.hi * 0.52; ctx.lineWidth = 1.1; ctx.stroke();
          /* 月光鳞波（集中在月亮下方，越近越宽） */
          ctx.fillStyle = 'rgba(226,238,255,1)';
          for (const gl of L.glint) {
            const gx = m.x + gl.g * (w * 0.035 + L.k * w * 0.16);
            if (gx < -24 || gx > w + 24) continue;
            const tw = Math.pow(0.5 + 0.5 * Math.sin(t * gl.sp + gl.ph), 3);
            if (tw < 0.05) continue;
            const gy = waveY(L, gx) + L.amp * 0.3;
            const gw = (2 + L.k * 11) * gl.len * (0.5 + tw * 0.75);
            ctx.globalAlpha = a * tw * gl.a * (0.45 + L.k * 0.45);
            ctx.beginPath(); ctx.ellipse(gx, gy, gw, 1.0 + L.k * 1.2, 0, 0, TAU); ctx.fill();
          }
          /* 浪尖白沫：短碎的亮斑，越近越大 */
          ctx.fillStyle = 'rgba(242,249,255,1)';
          for (const f of L.foam) {
            const fx = ((f.x + t * f.dr + 1) % 1) * (w + 80) - 40;
            const p = fx / L.len * TAU - t * L.sp + L.ph;
            const crest = Math.sin(p);
            if (crest < 0.5) continue;
            const kk = (crest - 0.5) / 0.5;
            const fy = waveY(L, fx) + 1.5 + (1 - kk) * L.amp * 0.35;
            const fl = (4 + L.k * 12) * f.len * kk;
            ctx.globalAlpha = a * (0.22 + 0.56 * kk) * (0.4 + L.k * 0.6) * (0.6 + 0.4 * Math.sin(t * f.sp + f.ph));
            ctx.beginPath(); ctx.ellipse(fx, fy, fl, 0.9 + L.k * 1.3, 0, 0, TAU); ctx.fill();
          }
        }
        /* 海平线薄雾，柔化海天交界 */
        const hz = ctx.createLinearGradient(0, hy - 34, 0, hy + 34);
        hz.addColorStop(0, 'rgba(178,160,206,0)');
        hz.addColorStop(0.5, 'rgba(178,170,222,0.22)');
        hz.addColorStop(1, 'rgba(60,80,150,0)');
        ctx.globalAlpha = a; ctx.fillStyle = hz; ctx.fillRect(0, hy - 34, w, 68);
        /* 月光倒影：月亮正下方的柔和光斑，叠在浪面上 */
        ctx.save();
        ctx.beginPath(); ctx.rect(0, hy, w, h - hy); ctx.clip();
        const ry = (h - hy) * 0.86;
        ctx.translate(m.x, hy + ry * 0.40);
        ctx.scale((w * 0.17) / ry, 1);
        const rg = ctx.createRadialGradient(0, 0, 0, 0, 0, ry);
        rg.addColorStop(0, 'rgba(186,208,255,0.26)');
        rg.addColorStop(0.45, 'rgba(136,168,255,0.12)');
        rg.addColorStop(1, 'rgba(100,140,255,0)');
        ctx.globalAlpha = a * (0.82 + 0.18 * Math.sin(t * 0.9));
        ctx.fillStyle = rg;
        ctx.beginPath(); ctx.arc(0, 0, ry, 0, TAU); ctx.fill();
        ctx.restore();
        /* 海天交界的一线微光 */
        const hl = ctx.createLinearGradient(0, hy - 2, 0, hy + 7);
        hl.addColorStop(0, 'rgba(170,190,250,0)');
        hl.addColorStop(0.5, 'rgba(184,202,255,0.34)');
        hl.addColorStop(1, 'rgba(120,150,230,0)');
        ctx.globalAlpha = a; ctx.fillStyle = hl; ctx.fillRect(0, hy - 2, w, 9);
        ctx.globalAlpha = 1;
      }
    },

    /* 下雨：斜雨丝 + 地面涟漪（小雨） */
    rain: {
      dur: 8, label: '小雨',
      init(w, h) {
        return {
          drops: Array.from({ length: 230 }, () => ({
            x: rand(-0.1, 1.1) * w, y: rand(-h, h), len: rand(14, 36),
            vy: rand(750, 1400), a: rand(0.18, 0.55), lw: rand(0.9, 1.7)
          })),
          ripples: []
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(28,42,72,0.5)'], [0.6, 'rgba(20,32,58,0.34)'], [1, 'rgba(16,26,46,0.42)']], w, h);
        ctx.lineCap = 'round';
        for (const d of s.drops) {
          d.y += d.vy * dt; d.x += d.vy * 0.20 * dt;
          if (d.y > h + 10) {
            if (s.ripples.length < 70 && d.x > 0 && d.x < w) s.ripples.push({ x: d.x, y: h - rand(1, 7), r: 1, max: rand(12, 30) });
            d.y = -rand(20, 160); d.x = rand(-0.15, 1.05) * w;
          }
          ctx.globalAlpha = a * d.a;
          ctx.strokeStyle = 'rgb(196,222,255)'; ctx.lineWidth = d.lw;
          ctx.beginPath(); ctx.moveTo(d.x, d.y); ctx.lineTo(d.x - d.len * 0.20, d.y - d.len); ctx.stroke();
        }
        for (let i = s.ripples.length - 1; i >= 0; i--) {
          const r = s.ripples[i];
          r.r += 30 * dt;
          const k = r.r / r.max;
          if (k >= 1) { s.ripples.splice(i, 1); continue; }
          ctx.globalAlpha = a * (1 - k) * 0.5;
          ctx.strokeStyle = 'rgba(200,228,255,1)'; ctx.lineWidth = 1.1;
          ctx.beginPath(); ctx.ellipse(r.x, r.y, r.r, r.r * 0.26, 0, 0, TAU); ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 大雨：雨丝更密、更快、更长，地面水花更多（不加闪电） */
    rainHeavy: {
      dur: 10, label: '大雨',
      init(w, h) {
        return {
          drops: Array.from({ length: 560 }, () => ({
            x: rand(-0.15, 1.15) * w, y: rand(-h * 1.4, h), len: rand(28, 66),
            vy: rand(1500, 2500), a: rand(0.20, 0.62), lw: rand(1.0, 2.2)
          })),
          splashes: [],
          gust: Array.from({ length: 7 }, () => ({
            y: rand(0.05, 0.95) * h, ph: rand(0, TAU), sp: rand(0.5, 1.1), a: rand(0.04, 0.10)
          }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(20,30,56,0.60)'], [0.5, 'rgba(14,24,46,0.42)'], [1, 'rgba(26,42,70,0.50)']], w, h);
        // 掠过画面的雨幕/风带，增加密集感
        for (const g of s.gust) {
          const gy = g.y + Math.sin(t * g.sp + g.ph) * 24;
          const gg = ctx.createLinearGradient(0, gy - 40, 0, gy + 40);
          gg.addColorStop(0, 'rgba(190,216,255,0)');
          gg.addColorStop(0.5, `rgba(190,216,255,${g.a})`);
          gg.addColorStop(1, 'rgba(190,216,255,0)');
          ctx.globalAlpha = a; ctx.fillStyle = gg;
          ctx.fillRect(0, gy - 40, w, 80);
        }
        ctx.lineCap = 'round';
        for (const d of s.drops) {
          d.y += d.vy * dt; d.x += d.vy * 0.27 * dt;
          if (d.y > h + 14) {
            if (s.splashes.length < 170 && d.x > 0 && d.x < w) s.splashes.push({ x: d.x, y: h - rand(1, 8), r: 1, max: rand(14, 36) });
            d.y = -rand(30, 260); d.x = rand(-0.20, 1.05) * w;
          }
          ctx.globalAlpha = a * d.a;
          ctx.strokeStyle = 'rgb(204,228,255)'; ctx.lineWidth = d.lw;
          ctx.beginPath(); ctx.moveTo(d.x, d.y); ctx.lineTo(d.x - d.len * 0.27, d.y - d.len); ctx.stroke();
        }
        for (let i = s.splashes.length - 1; i >= 0; i--) {
          const r = s.splashes[i];
          r.r += 46 * dt;
          const k = r.r / r.max;
          if (k >= 1) { s.splashes.splice(i, 1); continue; }
          ctx.globalAlpha = a * (1 - k) * 0.6;
          ctx.strokeStyle = 'rgba(206,232,255,1)'; ctx.lineWidth = 1.3;
          ctx.beginPath(); ctx.ellipse(r.x, r.y, r.r, r.r * 0.24, 0, 0, TAU); ctx.stroke();
          // 水花小点
          if (k < 0.45) {
            ctx.fillStyle = 'rgba(220,240,255,0.75)';
            ctx.beginPath(); ctx.arc(r.x - r.r * 0.4, r.y - 6 * (1 - k) * 2, 1.3, 0, TAU); ctx.fill();
            ctx.beginPath(); ctx.arc(r.x + r.r * 0.45, r.y - 9 * (1 - k) * 2, 1.1, 0, TAU); ctx.fill();
          }
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 下雪：远近两层雪花飘落 */
    snow: {
      dur: 8.5, label: '下雪',
      init(w, h) {
        return {
          flakes: Array.from({ length: 150 }, () => {
            const near = Math.random() < 0.22;
            return {
              x: Math.random() * w, y: Math.random() * h,
              r: near ? rand(3.2, 6.5) : rand(0.9, 2.6),
              vy: near ? rand(70, 130) : rand(26, 78),
              ph: rand(0, TAU), sp: rand(0.5, 1.6), a: near ? rand(0.18, 0.4) : rand(0.45, 0.9)
            };
          })
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(150,176,220,0.24)'], [0.6, 'rgba(140,168,214,0.14)'], [1, 'rgba(210,228,250,0.26)']], w, h);
        for (const f of s.flakes) {
          f.y += f.vy * dt; f.x += Math.sin(t * f.sp + f.ph) * 22 * dt;
          if (f.y > h + 12) { f.y = -12; f.x = Math.random() * w; }
          if (f.x < -14) f.x = w + 12; else if (f.x > w + 14) f.x = -12;
          if (f.r > 3) {
            const g = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, f.r * 1.8);
            g.addColorStop(0, `rgba(255,255,255,${f.a})`);
            g.addColorStop(0.6, `rgba(240,246,255,${f.a * 0.5})`);
            g.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.globalAlpha = a; ctx.fillStyle = g;
            ctx.beginPath(); ctx.arc(f.x, f.y, f.r * 1.8, 0, TAU); ctx.fill();
          } else {
            ctx.globalAlpha = a * f.a; ctx.fillStyle = '#fff';
            ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, TAU); ctx.fill();
          }
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 樱花：花瓣翻转飘落 */
    sakura: {
      dur: 8.5, label: '樱花',
      init(w, h) {
        return {
          petals: Array.from({ length: 78 }, () => ({
            x: Math.random() * w * 1.2, y: rand(-h, h),
            r: rand(4.5, 11), vy: rand(36, 92), drift: rand(8, 26),
            sway: rand(16, 52), ph: rand(0, TAU), rot: rand(0, TAU), vr: rand(-1.6, 1.6), fs: rand(1.2, 2.6),
            a: rand(0.55, 0.95),
            c: pick(['255,183,206', '255,206,222', '255,160,190', '255,226,235', '255,172,200'])
          }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(255,170,200,0.14)'], [0.5, 'rgba(255,190,214,0.07)'], [1, 'rgba(255,170,200,0.14)']], w, h);
        for (const p of s.petals) {
          p.y += p.vy * dt; p.x += p.drift * dt; p.rot += p.vr * dt;
          if (p.y > h + 16) { p.y = -16; p.x = rand(-0.1, 1.0) * w; }
          if (p.x > w + 20) p.x = -18;
          const px = p.x + Math.sin(t * p.fs + p.ph) * p.sway * 0.35;
          const flip = 0.45 + 0.55 * Math.abs(Math.sin(t * p.fs * 0.9 + p.ph));
          ctx.save();
          ctx.translate(px, p.y); ctx.rotate(p.rot); ctx.scale(1, flip);
          ctx.globalAlpha = a * p.a;
          ctx.fillStyle = `rgba(${p.c},1)`;
          ctx.beginPath();
          ctx.moveTo(0, -p.r);
          ctx.bezierCurveTo(p.r * 0.95, -p.r * 0.62, p.r * 0.85, p.r * 0.55, 0, p.r * 0.85);
          ctx.bezierCurveTo(-p.r * 0.85, p.r * 0.55, -p.r * 0.95, -p.r * 0.62, 0, -p.r);
          ctx.fill();
          ctx.restore();
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 微风：流动风丝 + 卷起的落叶 */
    wind: {
      dur: 7.5, label: '微风',
      init(w, h) {
        return {
          streaks: Array.from({ length: 26 }, () => ({
            y: rand(0.06, 0.94) * h, len: rand(0.10, 0.30) * w,
            sp: rand(0.22, 0.55), off: rand(0, 1.6), amp: rand(4, 16),
            lw: rand(1, 2.2), a: rand(0.10, 0.26), ph: rand(0, TAU)
          })),
          leaves: Array.from({ length: 18 }, () => ({
            x: Math.random() * w, y: Math.random() * h, r: rand(4, 8),
            vx: rand(70, 180), rot: rand(0, TAU), vr: rand(-3, 3), ph: rand(0, TAU), amp: rand(10, 34),
            c: pick(['168,196,120', '210,170,96', '140,176,110', '226,196,120']), a: rand(0.5, 0.85)
          }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(120,170,170,0.10)'], [0.5, 'rgba(160,200,200,0.05)'], [1, 'rgba(120,170,170,0.10)']], w, h);
        ctx.lineCap = 'round';
        for (const st of s.streaks) {
          const prog = ((t * st.sp + st.off) % 1.6) - 0.3;
          const x0 = prog * w, x1 = x0 + st.len;
          if (x1 < -20 || x0 > w + 20) continue;
          const grad = ctx.createLinearGradient(x0, st.y, x1, st.y);
          grad.addColorStop(0, 'rgba(235,248,255,0)');
          grad.addColorStop(0.45, `rgba(235,248,255,${st.a})`);
          grad.addColorStop(1, 'rgba(235,248,255,0)');
          ctx.globalAlpha = a; ctx.strokeStyle = grad; ctx.lineWidth = st.lw;
          ctx.beginPath();
          for (let k = 0; k <= 18; k++) {
            const u = k / 18, px = x0 + st.len * u;
            const py = st.y + Math.sin(u * 5.2 + t * 3.2 + st.ph) * st.amp * Math.sin(u * Math.PI);
            k === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
          }
          ctx.stroke();
        }
        for (const lf of s.leaves) {
          lf.x += lf.vx * dt; lf.rot += lf.vr * dt;
          if (lf.x > w + 24) { lf.x = -24; lf.y = rand(0.05, 0.95) * h; }
          const ly = lf.y + Math.sin(t * 1.7 + lf.ph) * lf.amp * 0.4;
          ctx.save();
          ctx.translate(lf.x, ly); ctx.rotate(lf.rot);
          ctx.scale(1, 0.35 + 0.65 * Math.abs(Math.sin(t * 2.4 + lf.ph)));
          ctx.globalAlpha = a * lf.a; ctx.fillStyle = `rgb(${lf.c})`;
          ctx.beginPath(); ctx.ellipse(0, 0, lf.r, lf.r * 0.55, 0, 0, TAU); ctx.fill();
          ctx.restore();
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 火焰：底部跳动火光 + 上升火星 */
    fire: {
      dur: 8, label: '火焰',
      init(w, h) {
        return {
          embers: Array.from({ length: 120 }, () => ({
            x: Math.random() * w, y: rand(0.35, 1) * h, vy: rand(45, 150), vx: rand(-22, 22),
            r: rand(0.9, 2.6), ph: rand(0, TAU), sp: rand(2, 5),
            c: pick(['255,196,92', '255,140,52', '255,224,150', '255,110,40'])
          }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        const g = ctx.createRadialGradient(w * 0.5, h * 1.04, 0, w * 0.5, h * 1.04, h * 0.95);
        g.addColorStop(0, 'rgba(255,110,30,0.52)');
        g.addColorStop(0.35, 'rgba(230,60,16,0.26)');
        g.addColorStop(0.75, 'rgba(140,24,10,0.10)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.globalAlpha = a; ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
        ctx.save(); ctx.globalCompositeOperation = 'lighter';
        const tongues = [[0.24, 0.9, 1.2], [0.5, 1.3, 1.7], [0.76, 0.95, 1.05], [0.38, 0.8, 1.4], [0.63, 0.85, 1.3]];
        for (const [kx, base, sp] of tongues) {
          const fl = 0.82 + 0.18 * Math.sin(t * 7 * sp + kx * 20) + 0.08 * Math.sin(t * 13 * sp);
          const R = h * 0.42 * base * fl;
          const cx0 = w * kx + Math.sin(t * 3 * sp + kx * 9) * 8;
          const fg = ctx.createRadialGradient(cx0, h + 12, 0, cx0, h + 12, R);
          fg.addColorStop(0, 'rgba(255,190,80,0.55)');
          fg.addColorStop(0.35, 'rgba(255,110,30,0.35)');
          fg.addColorStop(0.7, 'rgba(210,50,16,0.12)');
          fg.addColorStop(1, 'rgba(120,20,0,0)');
          ctx.globalAlpha = a; ctx.fillStyle = fg;
          ctx.beginPath(); ctx.arc(cx0, h + 12, R, 0, TAU); ctx.fill();
        }
        ctx.restore();
        for (const e of s.embers) {
          e.y -= e.vy * dt; e.x += (e.vx + Math.sin(t * 2.2 + e.ph) * 16) * dt;
          if (e.y < h * 0.12) { e.y = h + rand(0, 40); e.x = rand(0.1, 0.9) * w; }
          const fl = 0.45 + 0.55 * Math.abs(Math.sin(t * e.sp + e.ph));
          ctx.globalAlpha = a * fl;
          ctx.fillStyle = `rgb(${e.c})`;
          ctx.beginPath(); ctx.arc(e.x, e.y, e.r * (0.7 + 0.5 * fl), 0, TAU); ctx.fill();
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 萤火虫：暗夜草丛里明灭飘浮的荧光点 */
    fireflies: {
      dur: 9, label: '萤火',
      init(w, h) {
        return {
          flies: Array.from({ length: 44 }, () => ({
            x: Math.random() * w, y: Math.random() * h,
            ax: rand(24, 110), ay: rand(18, 70), sx: rand(0.25, 0.8), sy: rand(0.3, 0.9),
            ph: rand(0, TAU), ph2: rand(0, TAU), r: rand(1.5, 3.1)
          })),
          bokeh: Array.from({ length: 10 }, () => ({ x: Math.random() * w, y: Math.random() * h, r: rand(26, 70), a: rand(0.04, 0.09) }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(4,20,16,0.58)'], [0.6, 'rgba(8,32,24,0.42)'], [1, 'rgba(10,40,28,0.50)']], w, h);
        for (const b of s.bokeh) {
          const bx = b.x + Math.sin(t * 0.3 + b.r) * 30, by = b.y + Math.cos(t * 0.24 + b.r) * 20;
          const g = ctx.createRadialGradient(bx, by, 0, bx, by, b.r);
          g.addColorStop(0, `rgba(190,255,130,${b.a})`); g.addColorStop(1, 'rgba(190,255,130,0)');
          ctx.globalAlpha = a; ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(bx, by, b.r, 0, TAU); ctx.fill();
        }
        for (const f of s.flies) {
          const fx0 = f.x + Math.sin(t * f.sx + f.ph) * f.ax + Math.sin(t * f.sx * 2.7 + f.ph2) * f.ax * 0.25;
          const fy0 = f.y + Math.cos(t * f.sy + f.ph2) * f.ay + Math.sin(t * f.sy * 2.1 + f.ph) * f.ay * 0.25;
          const pulse = Math.pow(0.5 + 0.5 * Math.sin(t * 2.4 + f.ph), 2);
          const al = 0.12 + 0.88 * pulse;
          const g = ctx.createRadialGradient(fx0, fy0, 0, fx0, fy0, f.r * 9);
          g.addColorStop(0, `rgba(235,255,170,${0.85 * al})`);
          g.addColorStop(0.25, `rgba(200,255,110,${0.42 * al})`);
          g.addColorStop(1, 'rgba(160,255,90,0)');
          ctx.globalAlpha = a; ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(fx0, fy0, f.r * 9, 0, TAU); ctx.fill();
          ctx.globalAlpha = a * al; ctx.fillStyle = 'rgba(250,255,220,0.95)';
          ctx.beginPath(); ctx.arc(fx0, fy0, f.r * 0.6, 0, TAU); ctx.fill();
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 闪电：雷暴夜空 —— 压城云层 + 分叉主闪 + 云底放电 + 山脊剪影 + 雨丝 */
    lightning: {
      dur: 4.0, label: '闪电',
      init(w, h) {
        const horizon = h * 0.85;
        /* 雷云：常暗；闪电时被照亮的云团整体提亮（同色系插值，不再叠加光斑） */
        const clouds = Array.from({ length: 11 }, () => ({
          x: rand(-0.08, 1.08) * w, y: rand(-0.03, horizon * 0.74),
          blobs: Array.from({ length: 3 + ((Math.random() * 3) | 0) }, (_, i) => ({
            dx: (i === 0 ? 0 : rand(-1, 1)) * w * 0.11,
            dy: (i === 0 ? 0 : rand(-1, 1)) * h * 0.030,
            rx: rand(0.085, 0.20) * w,
            ry: rand(0.045, 0.095) * h
          })),
          sp: rand(0.004, 0.011) * (Math.random() < 0.5 ? -1 : 1),
          a: rand(0.55, 0.95), lit: rand(0.55, 1)
        }));
        const ridge = [];
        const N = 30;
        for (let i = 0; i <= N; i++) {
          ridge.push(horizon + h * (0.030 * Math.sin(i * 0.52 + 0.8) + 0.016 * Math.sin(i * 1.31 + 2.1) + rand(-0.006, 0.006)));
        }
        const rain = Array.from({ length: 190 }, () => ({
          x: rand(-0.1, 1.15) * w, y: rand(0, h), len: rand(12, 30), vy: rand(900, 1500)
        }));
        const strikes = [0.82, 1.92].map((t0, idx) => {
          const sx = (idx === 0 ? rand(0.14, 0.46) : rand(0.54, 0.86)) * w;
          const bottom = h * rand(0.88, 0.95);          // 延伸进山脊后面，不悬空
          const ex = sx + rand(-0.14, 0.14) * w;
          const main = boltPath(sx, h * 0.02, ex, bottom, 5, w * 0.032);
          const branches = [];
          const nb = 3 + ((Math.random() * 3) | 0);
          for (let b = 0; b < nb; b++) {
            const i0 = (main.length * rand(0.22, 0.7)) | 0;
            const [bx, by] = main[i0];
            const len = h * rand(0.13, 0.30);
            const ang = rand(0.4, 1.05) * (b % 2 ? 1 : -1) * (Math.random() < 0.75 ? 1 : 0.4);
            const bxp = Math.max(4, Math.min(w - 4, bx + Math.sin(ang) * len));
            const byp = Math.min(h * 0.92, by + Math.cos(ang) * len);
            branches.push({ pts: boltPath(bx, by, bxp, byp, 4, w * 0.015), w: rand(0.5, 0.85) });
          }
          return { t0, sx, main, branches };
        });
        return { horizon, clouds, ridge, rain, strikes };
      },
      draw(ctx, s, t, dt, a, w, h) {
        /* 每道主闪的亮度脉冲：快升慢降，带一次回击与长余晖 */
        const pulseAt = x => {
          if (x < 0) return 0;
          const env = Math.min(1, x / 0.05) * Math.exp(-Math.max(0, x - 0.05) / 0.30);
          const re = x >= 0.10 ? Math.min(1, (x - 0.10) / 0.04) * Math.exp(-Math.max(0, x - 0.14) / 0.18) * 0.55 : 0;
          const tail = x >= 0.30 ? Math.min(1, (x - 0.30) / 0.06) * Math.exp(-Math.max(0, x - 0.36) / 0.45) * 0.30 : 0;
          return Math.min(1, env + re + tail);
        };
        let mainPulse = 0;
        for (const st of s.strikes) {
          const p = pulseAt(t - st.t0);
          if (p > 0.15) mainPulse = Math.max(mainPulse, p);
        }
        /* 夜空 */
        const sky = ctx.createLinearGradient(0, 0, 0, h);
        sky.addColorStop(0, 'rgba(4,6,16,0.96)');
        sky.addColorStop(0.45, 'rgba(8,12,30,0.94)');
        sky.addColorStop(0.78, 'rgba(16,21,48,0.91)');
        sky.addColorStop(1, 'rgba(8,10,24,0.95)');
        ctx.globalAlpha = a; ctx.fillStyle = sky; ctx.fillRect(0, 0, w, h);
        /* 雷云：常暗 + 被闪电按距离照亮 */
        for (const c of s.clouds) {
          c.x += c.sp * dt;
          if (c.x > w + 240) c.x = -240; else if (c.x < -240) c.x = w + 240;
          let lit = 0;
          for (const st of s.strikes) {
            const p = pulseAt(t - st.t0);
            if (p > 0.01) {
              const d = Math.min(1, Math.abs(c.x - st.sx) / (w * 0.6));
              lit = Math.max(lit, p * (1 - d * 0.8) * c.lit);
            }
          }
          const k0 = 0.92 * lit, k1 = 0.62 * lit;
          for (const b of c.blobs) {
            const bx = c.x + b.dx, by = c.y + b.dy;
            if (bx < -b.rx || bx > w + b.rx) continue;
            ctx.save(); ctx.translate(bx, by); ctx.scale(1, Math.max(0.22, b.ry / b.rx));
            const g = ctx.createRadialGradient(0, 0, 0, 0, 0, b.rx);
            g.addColorStop(0, `rgba(${Math.round(13 + 52 * k0)},${Math.round(17 + 62 * k0)},${Math.round(40 + 102 * k0)},${(0.86 - 0.10 * lit) * c.a})`);
            g.addColorStop(0.55, `rgba(${Math.round(10 + 32 * k1)},${Math.round(13 + 40 * k1)},${Math.round(30 + 68 * k1)},${0.52 * c.a})`);
            g.addColorStop(1, 'rgba(5,7,18,0)');
            ctx.globalAlpha = a; ctx.fillStyle = g;
            ctx.beginPath(); ctx.arc(0, 0, b.rx, 0, TAU); ctx.fill();
            ctx.restore();
          }
        }
        /* 放电辉光 + 闪电本体 */
        for (const st of s.strikes) {
          const p = pulseAt(t - st.t0);
          if (p <= 0.004) continue;
          const glow = ctx.createRadialGradient(st.sx, h * 0.16, 0, st.sx, h * 0.16, Math.max(w, h) * 0.85);
          glow.addColorStop(0, `rgba(200,220,255,${0.5 * p})`);
          glow.addColorStop(0.22, `rgba(126,156,255,${0.24 * p})`);
          glow.addColorStop(0.55, `rgba(74,98,200,${0.09 * p})`);
          glow.addColorStop(1, 'rgba(50,70,170,0)');
          ctx.globalAlpha = a; ctx.fillStyle = glow; ctx.fillRect(0, 0, w, h);
          /* 主闪分三段逐级变细 */
          const n = st.main.length;
          const q1 = Math.round(n * 0.36), q2 = Math.round(n * 0.68);
          const pW = 0.8 + 0.2 * p;
          drawBolt(ctx, st.main.slice(0, q1 + 1), 3.4 * pW, p, a, 1);
          drawBolt(ctx, st.main.slice(q1, q2 + 1), 2.6 * pW, p, a, 0);
          drawBolt(ctx, st.main.slice(q2), 1.8 * pW, p, a, 0);
          for (const br of st.branches) drawBolt(ctx, br.pts, 1.6 * br.w, p * 0.82, a, 0);
        }
        /* 远山剪影（被闪光照亮山脊线） */
        ctx.beginPath();
        ctx.moveTo(-4, h + 4);
        s.ridge.forEach((v, i) => ctx.lineTo(i / (s.ridge.length - 1) * w, v));
        ctx.lineTo(w + 4, h + 4); ctx.closePath();
        const rg = ctx.createLinearGradient(0, s.horizon - h * 0.06, 0, h);
        rg.addColorStop(0, 'rgba(10,13,30,0.97)');
        rg.addColorStop(0.35, 'rgba(4,6,16,0.98)');
        rg.addColorStop(1, 'rgba(2,3,8,1)');
        ctx.globalAlpha = a; ctx.fillStyle = rg; ctx.fill();
        if (mainPulse > 0.01) {
          ctx.beginPath();
          s.ridge.forEach((v, i) => { const x = i / (s.ridge.length - 1) * w; if (i === 0) ctx.moveTo(x, v); else ctx.lineTo(x, v); });
          ctx.strokeStyle = 'rgba(150,180,255,1)'; ctx.lineWidth = 1.2;
          ctx.globalAlpha = a * mainPulse * 0.55; ctx.stroke();
        }
        /* 雨丝（合并单路径，闪电时被照亮） */
        ctx.beginPath();
        for (const r of s.rain) {
          r.y += r.vy * dt; r.x -= r.vy * 0.16 * dt;
          if (r.y > h + 24) { r.y = -rand(20, 160); r.x = rand(-0.05, 1.15) * w; }
          ctx.moveTo(r.x, r.y); ctx.lineTo(r.x - r.len * 0.16, r.y - r.len);
        }
        ctx.strokeStyle = 'rgb(186,206,255)'; ctx.lineWidth = 1.1; ctx.lineCap = 'round';
        ctx.globalAlpha = a * (0.12 + mainPulse * 0.18); ctx.stroke();
        ctx.globalAlpha = 1;
      }
    },

    /* 日出：破晓天色 + 升起的太阳 + 放射光芒 + 远山 + 飞鸟 */
    sunrise: {
      dur: 9, label: '日出',
      init(w, h) {
        return {
          sx: w * rand(0.35, 0.65),
          birds: Array.from({ length: 6 }, () => ({
            x: rand(-0.2, 1.0) * w, y: rand(0.12, 0.42) * h, vx: rand(38, 78),
            s: rand(7, 13), ph: rand(0, TAU), fs: rand(5, 8)
          })),
          streaks: Array.from({ length: 10 }, (_, i) => ({
            a: (i / 10) * 0.55 - 0.28, sp: rand(0.25, 0.5), len: rand(0.35, 0.75), ph: rand(0, TAU)
          }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        const hy = h * 0.72;
        tint(ctx, a, [[0, 'rgba(24,22,66,0.58)'], [0.38, 'rgba(76,48,110,0.44)'], [0.66, 'rgba(214,108,110,0.44)'], [0.86, 'rgba(255,170,96,0.46)'], [1, 'rgba(255,208,130,0.34)']], w, h);
        const p = Math.min(1, t / 8.4);
        const sy = h * (0.80 - 0.40 * p);           // 太阳从 0.80h 升到 0.40h
        const R = Math.min(w, h) * 0.15;
        // 放射光芒
        ctx.save();
        ctx.translate(s.sx, sy);
        for (const st of s.streaks) {
          const ang = st.a + Math.sin(t * st.sp + st.ph) * 0.08;
          const L = Math.min(w, h) * st.len * 1.25;
          const g = ctx.createLinearGradient(0, 0, Math.cos(ang) * L, Math.sin(ang) * L);
          g.addColorStop(0, 'rgba(255,232,160,0.16)');
          g.addColorStop(1, 'rgba(255,220,140,0)');
          ctx.globalAlpha = a; ctx.fillStyle = g;
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.lineTo(Math.cos(ang - 0.028) * L, Math.sin(ang - 0.028) * L);
          ctx.lineTo(Math.cos(ang + 0.028) * L, Math.sin(ang + 0.028) * L);
          ctx.closePath(); ctx.fill();
        }
        ctx.restore();
        // 光晕
        const gg = ctx.createRadialGradient(s.sx, sy, R * 0.15, s.sx, sy, R * 4.6);
        gg.addColorStop(0, 'rgba(255,236,170,0.85)');
        gg.addColorStop(0.3, 'rgba(255,166,86,0.38)');
        gg.addColorStop(0.65, 'rgba(255,120,90,0.14)');
        gg.addColorStop(1, 'rgba(255,110,80,0)');
        ctx.globalAlpha = a; ctx.fillStyle = gg; ctx.fillRect(0, 0, w, h);
        // 太阳（地平线以下被遮住）
        ctx.save(); ctx.beginPath(); ctx.rect(0, 0, w, hy); ctx.clip();
        const sg = ctx.createRadialGradient(s.sx - R * 0.2, sy - R * 0.25, R * 0.08, s.sx, sy, R);
        sg.addColorStop(0, 'rgba(255,252,228,0.98)');
        sg.addColorStop(0.55, 'rgba(255,224,130,0.97)');
        sg.addColorStop(1, 'rgba(255,150,70,0.92)');
        ctx.fillStyle = sg; ctx.beginPath(); ctx.arc(s.sx, sy, R, 0, TAU); ctx.fill();
        ctx.restore();
        // 远山剪影
        ctx.fillStyle = 'rgba(30,20,52,0.55)';
        ctx.beginPath(); ctx.moveTo(0, hy);
        for (let x = 0; x <= w; x += w / 24) ctx.lineTo(x, hy - 10 - Math.sin(x * 0.006 + 1.2) * 14 - Math.sin(x * 0.017) * 7);
        ctx.lineTo(w, hy); ctx.closePath(); ctx.fill();
        // 地平线光带
        const hg = ctx.createLinearGradient(0, hy - 2, 0, hy + 40);
        hg.addColorStop(0, 'rgba(255,236,180,0.62)'); hg.addColorStop(1, 'rgba(255,170,90,0)');
        ctx.globalAlpha = a; ctx.fillStyle = hg; ctx.fillRect(0, hy - 2, w, 42);
        // 飞鸟
        ctx.strokeStyle = 'rgba(38,26,54,0.78)'; ctx.lineCap = 'round'; ctx.lineWidth = 1.6;
        for (const b of s.birds) {
          b.x += b.vx * dt;
          if (b.x > w + 40) { b.x = -40; b.y = rand(0.12, 0.42) * h; }
          const by = b.y + Math.sin(t * 0.9 + b.ph) * 12;
          const flap = Math.sin(t * b.fs + b.ph);
          ctx.beginPath();
          ctx.moveTo(b.x - b.s, by - flap * b.s * 0.42);
          ctx.quadraticCurveTo(b.x - b.s * 0.4, by - b.s * 0.1, b.x, by);
          ctx.quadraticCurveTo(b.x + b.s * 0.4, by - b.s * 0.1, b.x + b.s, by - flap * b.s * 0.42);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 烟花：夜空中接连炸开的多色礼花 + 拖尾 */
    fireworks: {
      dur: 8.2, label: '烟花',
      init(w, h) {
        return {
          schedule: [0.4, 1.35, 2.3, 3.25, 4.2, 5.15, 6.1, 7.0],
          next: 0, bursts: [],
          colors: ['255,96,128', '255,206,86', '118,222,255', '186,146,255', '128,255,178', '255,142,72', '255,255,255']
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(6,10,26,0.66)'], [0.6, 'rgba(10,16,40,0.5)'], [1, 'rgba(14,22,50,0.42)']], w, h);
        while (s.next < s.schedule.length && t >= s.schedule[s.next]) {
          const cx = rand(0.16, 0.84) * w, cy = rand(0.16, 0.44) * h;
          const col = s.colors[(Math.random() * s.colors.length) | 0];
          const n = 54 + ((Math.random() * 26) | 0);
          const parts = [];
          for (let i = 0; i < n; i++) {
            const ang = Math.random() * TAU, sp = rand(0.4, 1) * Math.min(w, h) * 0.19;
            parts.push({ vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, r: rand(1.1, 2.4), tw: rand(0, TAU) });
          }
          s.bursts.push({ t0: s.schedule[s.next], cx, cy, col, parts, life: rand(1.5, 2.0) });
          s.next++;
        }
        for (let i = s.bursts.length - 1; i >= 0; i--) {
          const b = s.bursts[i];
          const u = t - b.t0;
          if (u > b.life) { s.bursts.splice(i, 1); continue; }
          const k = u / b.life;
          const flash = Math.max(0, 1 - u / 0.28);
          if (flash > 0) {
            const fr = Math.min(w, h) * 0.16;
            const fg = ctx.createRadialGradient(b.cx, b.cy, 0, b.cx, b.cy, fr);
            fg.addColorStop(0, `rgba(${b.col},${0.65 * flash})`);
            fg.addColorStop(1, `rgba(${b.col},0)`);
            ctx.globalAlpha = a; ctx.fillStyle = fg;
            ctx.beginPath(); ctx.arc(b.cx, b.cy, fr, 0, TAU); ctx.fill();
          }
          const fall = k * k * Math.min(w, h) * 0.10;
          const ease = uu => 1 - Math.pow(1 - uu, 2.2);
          for (const p of b.parts) {
            const px = b.cx + p.vx * ease(k) * 0.95;
            const py = b.cy + p.vy * ease(k) * 0.95 + fall;
            const tw = 0.55 + 0.45 * Math.sin(t * 18 + p.tw);
            ctx.globalAlpha = a * (1 - k) * tw;
            ctx.fillStyle = `rgb(${b.col})`;
            ctx.beginPath(); ctx.arc(px, py, p.r * (0.6 + 0.4 * (1 - k)), 0, TAU); ctx.fill();
            if (k < 0.45) {
              const p0 = Math.max(0, k - 0.05);
              const px2 = b.cx + p.vx * ease(p0) * 0.95;
              const py2 = b.cy + p.vy * ease(p0) * 0.95 + p0 * p0 * Math.min(w, h) * 0.10;
              ctx.globalAlpha = a * (1 - k) * tw * 0.35;
              ctx.strokeStyle = `rgb(${b.col})`; ctx.lineWidth = p.r * 0.8; ctx.lineCap = 'round';
              ctx.beginPath(); ctx.moveTo(px2, py2); ctx.lineTo(px, py); ctx.stroke();
            }
          }
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 城市夜景：双层楼群剪影 + 明灭窗灯 + 霓虹地平线 + 探照光柱 */
    city: {
      dur: 9, label: '城市夜景',
      init(w, h) {
        const mk = (minH, maxH, col) => {
          const arr = [];
          let x = -rand(0, 0.04) * w;
          while (x < w) {
            const bw = rand(0.045, 0.095) * w;
            const bh = rand(minH, maxH) * h;
            const cols = Math.max(2, Math.round(bw / 22));
            const rows = Math.max(2, Math.round(bh / 28));
            const lit = [];
            for (let r = 0; r < rows; r++) {
              const row = [];
              for (let c = 0; c < cols; c++) row.push(Math.random() < 0.40 ? (Math.random() < 0.32 ? 2 : 1) : 0);
              lit.push(row);
            }
            arr.push({ x, w: bw, h: bh, cols, rows, lit, seed: rand(0, 100), col });
            x += bw + rand(0.004, 0.016) * w;
          }
          return arr;
        };
        return {
          back: mk(0.16, 0.34, 'rgba(30,28,72,0.72)'),
          front: mk(0.24, 0.46, 'rgba(14,14,38,0.92)'),
          stars: Array.from({ length: 60 }, () => ({ x: Math.random() * w, y: Math.random() * h * 0.45, r: rand(0.4, 1.3), ph: rand(0, TAU), sp: rand(1, 2.4) }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(10,8,40,0.66)'], [0.5, 'rgba(26,16,62,0.5)'], [0.82, 'rgba(60,26,84,0.44)'], [1, 'rgba(20,16,50,0.5)']], w, h);
        for (const st of s.stars) {
          ctx.globalAlpha = a * 0.7 * (0.4 + 0.6 * Math.abs(Math.sin(t * st.sp + st.ph)));
          ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(st.x, st.y, st.r, 0, TAU); ctx.fill();
        }
        const ng = ctx.createLinearGradient(0, h * 0.62, 0, h);
        ng.addColorStop(0, 'rgba(255,70,170,0)');
        ng.addColorStop(0.55, 'rgba(255,70,170,0.16)');
        ng.addColorStop(1, 'rgba(70,180,255,0.24)');
        ctx.globalAlpha = a; ctx.fillStyle = ng; ctx.fillRect(0, h * 0.62, w, h * 0.38);
        // 探照光柱
        for (let i = 0; i < 2; i++) {
          const bx = w * (i ? 0.68 : 0.3), ang = -Math.PI / 2 + Math.sin(t * 0.5 + i * 2.3) * 0.5;
          const L = h * 0.75;
          const g = ctx.createLinearGradient(bx, h, bx + Math.cos(ang) * L, h + Math.sin(ang) * L);
          g.addColorStop(0, 'rgba(190,210,255,0.18)'); g.addColorStop(1, 'rgba(190,210,255,0)');
          ctx.globalAlpha = a; ctx.fillStyle = g;
          ctx.beginPath(); ctx.moveTo(bx, h);
          ctx.lineTo(bx + Math.cos(ang - 0.05) * L, h + Math.sin(ang - 0.05) * L);
          ctx.lineTo(bx + Math.cos(ang + 0.05) * L, h + Math.sin(ang + 0.05) * L);
          ctx.closePath(); ctx.fill();
        }
        const drawLayer = (arr, dim) => {
          for (const b of arr) {
            const y0 = h - b.h;
            ctx.globalAlpha = a; ctx.fillStyle = b.col;
            ctx.fillRect(b.x, y0, b.w, b.h);
            if (b.seed > 86) ctx.fillRect(b.x + b.w * 0.48, y0 - 10, 2, 10);
            const cw = b.w / b.cols, ch = b.h / b.rows;
            for (let r = 1; r < b.rows - 1; r++) {
              for (let c = 1; c < b.cols - 1; c++) {
                const v = b.lit[r][c];
                if (!v) continue;
                const flick = 0.55 + 0.45 * Math.sin(t * (1.2 + (c * 0.7 + r) % 2.5) + b.seed + c * 1.7 + r * 2.3);
                ctx.globalAlpha = a * dim * flick;
                ctx.fillStyle = v === 2 ? 'rgba(255,190,110,1)' : 'rgba(150,210,255,1)';
                ctx.fillRect(b.x + c * cw + cw * 0.28, y0 + r * ch + ch * 0.28, Math.max(2, cw * 0.42), Math.max(2, ch * 0.42));
              }
            }
          }
        };
        drawLayer(s.back, 0.55);
        drawLayer(s.front, 0.95);
        ctx.globalAlpha = 1;
      }
    },

    /* 落叶：秋日暖色枫叶翻转飘落 */
    autumn: {
      dur: 8.5, label: '落叶',
      init(w, h) {
        return {
          leaves: Array.from({ length: 52 }, () => ({
            x: Math.random() * w * 1.2 - w * 0.1, y: rand(-h, h),
            r: rand(6, 13), vy: rand(44, 105), drift: rand(-6, 22),
            sway: rand(20, 60), ph: rand(0, TAU), rot: rand(0, TAU), vr: rand(-2.2, 2.2),
            fs: rand(1.1, 2.4), a: rand(0.55, 0.92),
            c: pick(['214,92,44', '236,146,52', '198,58,48', '242,176,66', '166,84,42', '206,110,40'])
          }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(255,150,70,0.13)'], [0.5, 'rgba(255,180,100,0.07)'], [1, 'rgba(200,90,40,0.15)']], w, h);
        for (const p of s.leaves) {
          p.y += p.vy * dt; p.x += p.drift * dt; p.rot += p.vr * dt;
          if (p.y > h + 18) { p.y = -18; p.x = rand(-0.05, 1.05) * w; }
          if (p.x > w + 24) p.x = -20; else if (p.x < -24) p.x = w + 20;
          const px = p.x + Math.sin(t * p.fs + p.ph) * p.sway * 0.4;
          const flip = 0.32 + 0.68 * Math.abs(Math.sin(t * p.fs * 0.85 + p.ph));
          ctx.save();
          ctx.translate(px, p.y); ctx.rotate(p.rot); ctx.scale(1, flip);
          ctx.globalAlpha = a * p.a;
          ctx.fillStyle = `rgba(${p.c},1)`;
          ctx.beginPath();
          ctx.moveTo(0, -p.r);
          ctx.quadraticCurveTo(p.r * 0.95, -p.r * 0.2, 0, p.r);
          ctx.quadraticCurveTo(-p.r * 0.95, -p.r * 0.2, 0, -p.r);
          ctx.fill();
          ctx.strokeStyle = 'rgba(90,36,18,0.45)'; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(0, -p.r * 0.8); ctx.lineTo(0, p.r * 0.95); ctx.stroke();
          ctx.restore();
        }
        ctx.globalAlpha = 1;
      }
    },

    /* 心动：跟随心跳双拍明灭的粉色光晕 + 上浮的爱心 */
    heart: {
      dur: 8.5, label: '心动',
      init(w, h) {
        return {
          hearts: Array.from({ length: 30 }, () => ({
            x: Math.random() * w, y: rand(0, h), s: rand(5, 15), vy: rand(38, 96),
            sway: rand(14, 46), ph: rand(0, TAU), rs: rand(0.5, 1.3), rot: rand(-0.35, 0.35),
            a: rand(0.4, 0.9), c: pick(['255,110,150', '255,150,180', '255,86,120', '255,186,206'])
          }))
        };
      },
      draw(ctx, s, t, dt, a, w, h) {
        tint(ctx, a, [[0, 'rgba(255,90,130,0.14)'], [0.5, 'rgba(255,120,150,0.06)'], [1, 'rgba(255,80,120,0.16)']], w, h);
        // 心跳节奏（咚—哒 双拍）
        const u = (t % 0.86) / 0.86;
        const beat = Math.exp(-u * 9) + 0.55 * Math.exp(-Math.max(0, u - 0.2) * 9);
        const g = ctx.createRadialGradient(w * 0.5, h * 0.55, 0, w * 0.5, h * 0.55, Math.max(w, h) * (0.42 + 0.05 * beat));
        g.addColorStop(0, `rgba(255,110,150,${0.16 + 0.10 * beat})`);
        g.addColorStop(1, 'rgba(255,80,130,0)');
        ctx.globalAlpha = a; ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
        const heartPath = (cx0, cy0, sz) => {
          ctx.beginPath();
          ctx.moveTo(cx0, cy0 + sz * 1.05);
          ctx.bezierCurveTo(cx0 - sz * 1.5, cy0 + sz * 0.1, cx0 - sz * 0.75, cy0 - sz * 0.95, cx0, cy0 - sz * 0.28);
          ctx.bezierCurveTo(cx0 + sz * 0.75, cy0 - sz * 0.95, cx0 + sz * 1.5, cy0 + sz * 0.1, cx0, cy0 + sz * 1.05);
          ctx.closePath();
        };
        for (const p of s.hearts) {
          p.y -= p.vy * dt;
          if (p.y < -30) { p.y = h + 24; p.x = Math.random() * w; }
          const px = p.x + Math.sin(t * p.rs + p.ph) * p.sway * 0.5;
          const sc = 1 + 0.10 * beat * Math.min(1, p.s / 12);
          ctx.save();
          ctx.translate(px, p.y); ctx.rotate(p.rot + Math.sin(t * p.rs + p.ph) * 0.22); ctx.scale(sc, sc);
          ctx.globalAlpha = a * p.a;
          ctx.fillStyle = `rgb(${p.c})`;
          heartPath(0, 0, p.s);
          ctx.fill();
          ctx.restore();
        }
        ctx.globalAlpha = 1;
      }
    }
  };

  /* ---------- 关键词匹配 ---------- */
  function matchLine(text) {
    if (!text) return null;
    let best = null;
    for (const rule of RULES) {
      if (!FX[rule.fx]) continue;
      for (const w of rule.words) {
        if (text.includes(w) && (!best || w.length > best.word.length)) best = { fx: rule.fx, word: w };
      }
    }
    return best;
  }

  /* ---------- 画布与引擎 ---------- */
  let canvas = document.getElementById('fx-canvas');
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.id = 'fx-canvas';
    (document.body || document.documentElement).appendChild(canvas);
  }
  const ctx = canvas.getContext('2d');
  let W = window.innerWidth || 0, H = window.innerHeight || 0, dpr = 1, sized = false;
  let active = null, running = false, lastTs = 0, lastAny = 0, acc = 0, rafId = 0;
  let lastFire = null;
  let pendingResync = false;  // 离开前台再回来时，第一次 timeupdate 不补触发脚本节点
  const lastPer = {};
  const COOLDOWN_ANY = 900;    // 两次特效之间至少间隔
  const COOLDOWN_SAME = 14000; // 同一个特效的冷却，避免副歌反复刷屏
  // 性能：全屏粒子限帧 30fps + 降采样 1.25x（不再用 2x 视网膜），GPU 负载约为原来的 1/5
  const EFFECT_FPS = 30;
  const MIN_FRAME_MS = 1000 / EFFECT_FPS - 2;
  const MAX_DPR = 1.25;
  let enabled = localStorage.getItem('dhh_fx') !== '0';

  /* ---------- 单曲脚本状态 ---------- */
  let currentScript = null;   // 当前歌曲命中的 SCRIPTS 条目（无则为 null）
  let lastSec = 0;            // 上一次 timeupdate 的播放秒数

  function buildCues(script) {
    script._cues = script.cues.map(c => Object.assign({ fired: false, t: null }, c));
  }
  function onTrack(t) {
    currentScript = null;
    lastSec = 0;
    if (!t) return;
    const titleStr = (t.title || '') + ' ' + (t.file || '');
    const artistStr = (t.artist || '') + ' ' + (t.file || '');
    for (const s of SCRIPTS) {
      if (titleStr.includes(s.title) && artistStr.includes(s.artist)) {
        currentScript = s; buildCues(s); break;
      }
    }
  }
  function onLyric(lines) {
    if (!currentScript) return;
    const list = lines || [];
    for (const c of currentScript._cues) {
      if (c.at === 'intro') {
        c.t = c.start;
      } else {
        let n = 0, found = null;
        for (const l of list) {
          if (isCreditLine(l.content)) continue;   // 制作人员/版权行不算歌词
          if ((l.content || '').includes(c.match)) { n++; if (n === (c.nth || 1)) { found = l; break; } }
        }
        if (found) c.t = found.t + (c.delay || 0);
      }
      // 歌词晚到或中途播放时，已经过去的 cue 不再补触发
      if (c.t != null && !c.fired && lastSec > c.t + 3.2) c.fired = true;
    }
  }
  function onTime(sec) {
    const prev = lastSec;
    lastSec = sec;
    if (!currentScript) { pendingResync = false; return; }
    // 往回拖进度条：重置尚未到达的 cue
    if (prev - sec > 1.2) {
      for (const c of currentScript._cues) if (c.t == null || c.t > sec - 0.2) c.fired = false;
    }
    // 刚回到前台：离屏期间跨过的节点直接记为已触发，切回来不补放
    if (pendingResync) {
      pendingResync = false;
      for (const c of currentScript._cues) if (c.t != null && c.t <= sec) c.fired = true;
      return;
    }
    for (const c of currentScript._cues) {
      if (c.fired || c.t == null) continue;
      if (sec >= c.t) {
        if (sec - c.t <= 3.2) trigger(c.fx, false, { script: true, dur: c.dur });
        c.fired = true;
      }
    }
  }

  /* 画布懒分配：触发特效时才按当前窗口尺寸建全屏像素缓冲；关闭/结束后隐藏，不占合成层 */
  function applySize() {
    W = window.innerWidth; H = window.innerHeight;
    dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    sized = true;
  }
  function stopAndHide() {
    active = null; running = false; acc = 0;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (sized) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    canvas.style.display = 'none';
  }

  /* 前台判定：页面可见 且 浏览器窗口有焦点（主屏在这个网页上）。
     切标签页 / 最小化 / alt-tab 到游戏或其他窗口 / 切虚拟桌面 → 立刻停掉当前特效并禁止新触发 */
  function inForeground() {
    return !document.hidden && document.hasFocus();
  }
  function onLeaveForeground() {
    pendingResync = true;          // 回到页面后不补放离屏期间跨过的脚本节点
    if (active || running) stopAndHide();
  }
  window.addEventListener('blur', onLeaveForeground);
  window.addEventListener('pagehide', onLeaveForeground);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) onLeaveForeground();
    else pendingResync = true;     // 从后台标签回来：等下一次 timeupdate 对齐，不补触发
  });
  window.addEventListener('resize', () => {
    W = window.innerWidth; H = window.innerHeight;
    if (active) {
      applySize();
      active.s = FX[active.kind].init(W, H);
    }
  });

  function trigger(name, force, opts) {
    const fx = FX[name];
    if (!fx) return false;
    if (!enabled) return false;            // 总开关关闭时任何特效都不触发（含预览）
    if (!inForeground()) return false;     // 页面不在前台（切屏/失焦/隐藏）时任何特效都不触发，含预览
    const scripted = !!(opts && opts.script);
    const now = performance.now();
    if (!force && !scripted) {
      if (now - lastAny < COOLDOWN_ANY) return false;
      if (lastPer[name] && now - lastPer[name] < COOLDOWN_SAME) return false;
    }
    if (!sized || W !== window.innerWidth || H !== window.innerHeight) applySize();
    canvas.style.display = 'block';
    const dur = (opts && opts.dur) || fx.dur;
    active = { kind: name, t: 0, dur, s: fx.init(W, H) };
    lastFire = { name, dur };
    if (!force && !scripted) { lastAny = now; lastPer[name] = now; }
    if (!running) { running = true; lastTs = 0; acc = 0; rafId = requestAnimationFrame(frame); }
    return true;
  }

  function drawTag(context, label, a) {
    context.save();
    context.globalAlpha = a * 0.85;
    context.font = '600 12px "PingFang SC","Microsoft YaHei",sans-serif';
    context.textAlign = 'right'; context.textBaseline = 'bottom';
    context.fillStyle = 'rgba(255,255,255,.92)';
    context.fillText('✦ ' + label, W - 26, H - 20);
    context.restore();
  }

  function frame(ts) {
    rafId = 0;
    // 兜底：失焦/隐藏事件漏掉时，渲染循环自己也检查前台状态，不在前台立刻收尾
    if (!active || !inForeground()) { stopAndHide(); return; }
    if (!lastTs) { lastTs = ts; rafId = requestAnimationFrame(frame); return; }
    const real = (ts - lastTs) / 1000;
    lastTs = ts;
    acc += Math.min(0.1, real > 0 ? real : 0.016);
    if (acc * 1000 < MIN_FRAME_MS) { rafId = requestAnimationFrame(frame); return; }  // 限帧：未到下一帧间隔直接跳过重绘
    const dt = Math.min(0.08, acc);
    acc = 0;
    const fx = FX[active.kind];
    const t = active.t;
    const dur = active.dur || fx.dur;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    // 包络：0.8s 淡入，末尾 1.6s 淡出
    const a = Math.min(1, t / 0.8) * Math.min(1, Math.max(0, (dur - t) / 1.6));
    ctx.save();
    fx.draw(ctx, active.s, t, dt, a, W, H);
    ctx.restore();
    drawTag(ctx, fx.label, a);
    active.t += dt;
    if (active.t >= dur) { stopAndHide(); return; }
    rafId = requestAnimationFrame(frame);
  }

  /* ---------- 对外接口 ---------- */
  function onLine(text) {
    if (!enabled || !text) return;
    if (isCreditLine(text)) return;   // 只按真正的歌词内容触发，制作人员/版权信息不参与
    if (currentScript) return;   // 有专属脚本的歌曲，由脚本精确控制，不再走通用关键词
    const m = matchLine(text);
    if (m) trigger(m.fx, false);
  }
  function setEnabled(v) {
    enabled = !!v;
    localStorage.setItem('dhh_fx', enabled ? '1' : '0');
    if (!enabled) stopAndHide();
    syncUI();
  }

  /* ---------- 顶部「✦ 特效」菜单 ---------- */
  let uiReady = false;
  function syncUI() {
    if (!uiReady) return;
    const wrap = document.getElementById('fx-wrap');
    wrap.classList.toggle('off', !enabled);
    const sw = document.getElementById('fx-toggle');
    if (sw) sw.setAttribute('aria-checked', enabled ? 'true' : 'false');
    const st = document.getElementById('fx-switch-state');
    if (st) st.textContent = enabled ? '已开' : '已关';
  }
  function initUI() {
    const wrap = document.getElementById('fx-wrap');
    if (!wrap) return;
    uiReady = true;
    const chips = document.getElementById('fx-chips');
    chips.innerHTML = Object.keys(FX).map(k => `<button class="fx-chip" data-fx="${k}">${FX[k].label}</button>`).join('');
    chips.querySelectorAll('.fx-chip').forEach(c => {
      c.onclick = e => { e.stopPropagation(); if (enabled) trigger(c.dataset.fx, true); };
    });
    document.getElementById('btn-fx').onclick = e => { e.stopPropagation(); wrap.classList.toggle('open'); };
    document.getElementById('fx-toggle').onclick = e => { e.stopPropagation(); setEnabled(!enabled); };
    document.addEventListener('click', e => { if (!e.target.closest('#fx-wrap')) wrap.classList.remove('open'); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') wrap.classList.remove('open'); });
    syncUI();
  }
  initUI();

  // 调试/分享用：地址后加 ?fx=sunset 或 ?fx=rain,stars 直接预览
  const qfx = new URLSearchParams(location.search).get('fx');
  if (qfx) qfx.split(',').forEach(n => trigger(n.trim(), true));

  window.DhhFx = {
    onLine, trigger, matchLine, setEnabled, onTrack, onLyric, onTime, isCreditLine,
    lastFire: () => lastFire,
    isEnabled: () => enabled,
    names: () => Object.keys(FX),
    rules: () => RULES.map(r => ({ fx: r.fx, words: r.words.slice() })),
    scripts: () => SCRIPTS.map(s => ({ title: s.title, artist: s.artist, cues: s.cues.map(c => Object.assign({}, c)) }))
  };
})();
