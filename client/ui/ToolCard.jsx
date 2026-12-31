import { appActions } from '../logic/nav.js';
import { readInkwellToolMeta, metaRows, toolTitle, toolOpenTab } from '../logic/tool-meta.js';
import { Pill, Details, cls } from './Common.jsx';
import { InkIcon } from './Chrome.jsx';

function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue; }
    if (!block || typeof block !== 'object') continue;
    if (typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'image') parts.push('[图片]');
  }
  return parts.join('\n').trim();
}

function errorText(block) {
  const e = block && block.error;
  if (e && typeof e === 'object') {
    const code = e.code ? String(e.code) : '';
    const reason = e.reason ? String(e.reason) : '';
    const name = e.name ? String(e.name) : '';
    const text = [code, reason || name].filter(Boolean).join('：') || '工具执行失败';
    return text.slice(0, 500);
  }
  const content = extractContentText(block && block.content);
  return (content || '工具执行失败').slice(0, 500);
}

function rowTone(key, value) {
  if (key === 'healthy') return value === '是' ? 'good' : 'bad';
  if (key === 'storyOk') return value === '是' ? 'good' : 'bad';
  if (key === 'ledgerCorrupt' || key === 'acksCorrupt') return value === '是' ? 'bad' : 'good';
  if (key === 'ok') return value === '是' ? 'good' : 'bad';
  if (key === 'withinBudget') return value === '是' ? 'good' : 'warn';
  if (['canPromote', 'canCommit', 'ready', 'ackWritten'].includes(key)) return value === '是' ? 'good' : 'warn';
  if (key === 'verdict') {
    if (value === '通过') return 'good';
    if (value === '需作者裁决') return 'warn';
    if (value === '阻断' || value === '门禁不可用') return 'bad';
    return '';
  }
  if (key === 'status') {
    if (/已提交|成功|通过|就绪/.test(value)) return 'good';
    if (/拒绝|失败|阻断|损坏|不可用/.test(value)) return 'bad';
    if (/待|超|冲突|回滚/.test(value)) return 'warn';
    return '';
  }
  if (key === 'reason' || key === 'errorCode') return value && value !== '—' ? 'warn' : '';
  return '';
}

/**
 * 墨井 11 个模型工具的结果卡片（tool.call.toolview keyed/session）。
 * 只呈现宿主记录的 block.meta（来自 Node 侧 output.presentationMeta 的安全摘要）；
 * 没有 meta 的旧结果/失败调用回退到通用卡片与错误文本，不伪造成功。
 */
export function ToolCard(props) {
  const phase = props && props.phase;
  const block = props && props.block;
  const name = (props && props.toolName) || (block && block.name) || '';
  const isResult = phase === 'result';
  const isPreparing = phase === 'preparing';
  const isStart = phase === 'start';
  const meta = isResult ? readInkwellToolMeta(block && block.meta) : null;
  const rows = meta ? metaRows(meta) : [];
  const contentText = isResult ? extractContentText(block && block.content) : '';
  const failed = Boolean(isResult && block && block.isError);
  const openTab = toolOpenTab(name);

  const topRows = rows.slice(0, 5);
  const moreRows = rows.slice(5);
  const metaNote = meta ? '仅显示结果摘要，不含正文全文' : (failed ? '失败结果只显示错误信息' : '该结果没有 presentationMeta（旧会话），仅显示通用卡片');

  return (
    <div className="ik-toolcard" data-ik-toolcard={name || 'inkwell'} title={[name, isResult ? metaNote : null].filter(Boolean).join(' · ')}>
      <div className="ik-toolcard__head">
        <span className="ik-toolcard__badge" aria-hidden="true"><InkIcon size={14} /></span>
        <span className="ik-toolcard__title">{toolTitle(name)}</span>
        <span className="ik-spacer" />
        {isPreparing || isStart ? <Pill tone="info">{isStart ? '已开始' : '准备参数'}</Pill> : null}
        {isResult ? (failed ? <Pill tone="danger">执行失败</Pill> : <Pill tone="success">已完成</Pill>) : null}
      </div>

      {topRows.length > 0 ? (
        <div className="ik-toolcard__rows">
          {topRows.map((r) => (
            <div className="ik-toolcard__row" key={r.key}>
              <span className="ik-toolcard__key">{r.label}</span>
              <span className={cls('ik-toolcard__val', rowTone(r.key, r.value) && `ik-toolcard__val--${rowTone(r.key, r.value)}`)}>{r.value}</span>
            </div>
          ))}
        </div>
      ) : null}

      {moreRows.length > 0 ? (
        <Details summary="更多结果">
          <div className="ik-toolcard__rows">
            {moreRows.map((r) => (
              <div className="ik-toolcard__row" key={r.key}>
                <span className="ik-toolcard__key">{r.label}</span>
                <span className={cls('ik-toolcard__val', rowTone(r.key, r.value) && `ik-toolcard__val--${rowTone(r.key, r.value)}`)}>{r.value}</span>
              </div>
            ))}
          </div>
        </Details>
      ) : null}

      {failed ? <div className="ik-toolcard__text">{errorText(block)}</div> : null}
      {isResult && !failed && !meta && contentText ? <div className="ik-toolcard__text">{contentText.slice(0, 500)}</div> : null}
      {isPreparing ? <div className="ik-toolcard__text" title="正在准备参数">准备中…</div> : null}
      {isStart ? <div className="ik-toolcard__text">执行中…</div> : null}

      <div className="ik-toolcard__foot">
        <button type="button" className="ik-btn ik-btn--sm ik-btn--soft" onClick={() => appActions.openPanel(openTab)} title="打开墨井工作台的对应页面">
          打开墨井工作台
        </button>
        {typeof (props && props.inspect) === 'function' ? (
          <button type="button" className="ik-btn ik-btn--sm ik-btn--ghost" onClick={props.inspect}>查看调用详情</button>
        ) : null}
      </div>
    </div>
  );
}

export default ToolCard;
