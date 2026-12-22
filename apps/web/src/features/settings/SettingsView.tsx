import { useEffect, useState } from 'react';
import { KeyRound, LogOut, Save } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getAiConfig, saveAiConfig, testAiConfig, getAppSettings, saveAppSettings } from '../../api';
import type { User } from '../../types';
import { AgentSettings } from './AgentSettings';

const DRIVERS = [
  { value: 'mock', label: 'Mock（不调用真实模型）' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'openai-compatible', label: 'OpenAI 兼容（DeepSeek / 智谱 / 自建等）' },
  { value: 'ollama', label: 'Ollama（本地）' },
  { value: 'gemini', label: 'Gemini' }
];

/** One-click vendor presets — deliberately never touch API keys. */
const AI_PRESETS = [
  { label: 'DeepSeek', driver: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', completionModel: 'deepseek-chat', embeddingModel: 'text-embedding-3-small', embeddingDimension: 1536 },
  { label: 'OpenAI', driver: 'openai', baseUrl: 'https://api.openai.com/v1', completionModel: 'gpt-4o-mini', embeddingModel: 'text-embedding-3-small', embeddingDimension: 1536 },
  { label: '智谱 GLM', driver: 'openai-compatible', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', completionModel: 'glm-4-flash', embeddingModel: 'embedding-3', embeddingDimension: 1024 },
  { label: 'Ollama 本地', driver: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', completionModel: 'llama3.1', embeddingModel: 'nomic-embed-text', embeddingDimension: 768 }
];

const fieldStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  fontSize: 13
};
const inputStyle: React.CSSProperties = {
  padding: '6px 8px',
  border: '1px solid var(--border-strong)',
  borderRadius: 6,
  background: 'var(--surface)',
  color: 'var(--text, #111)'
};

export function SettingsView({ me, onLogout, fullWidth, onToggleFullWidth }: {
  me: User;
  onLogout: () => void;
  fullWidth: boolean;
  onToggleFullWidth: () => void;
}) {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['ai-config'],
    queryFn: getAiConfig
  });

  const [driver, setDriver] = useState('mock');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [completionModel, setCompletionModel] = useState('');
  const [embeddingBaseUrl, setEmbeddingBaseUrl] = useState('');
  const [embeddingApiKey, setEmbeddingApiKey] = useState('');
  const [embeddingModel, setEmbeddingModel] = useState('');
  const [embeddingDimension, setEmbeddingDimension] = useState(1536);
  const [personalOverrideEnabled, setPersonalOverrideEnabled] = useState(true);
  // Whether the user typed into the apiKey field. We only send apiKey when
  // touched: sending '' would CLEAR the stored key, which is not the intent
  // of a generic Save that only changed other fields.
  const [touched, setTouched] = useState(false);
  const [embeddingTouched, setEmbeddingTouched] = useState(false);
  const [organizeHour, setOrganizeHour] = useState(3);

  // Hydrate the form once the server config arrives.
  useEffect(() => {
    const cfg = data?.config;
    if (!cfg) return;
    setDriver(cfg.driver);
    setBaseUrl(cfg.baseUrl);
    setCompletionModel(cfg.completionModel);
    setEmbeddingBaseUrl(cfg.embeddingBaseUrl ?? '');
    setEmbeddingModel(cfg.embeddingModel);
    setEmbeddingDimension(cfg.embeddingDimension);
    setPersonalOverrideEnabled(cfg.personalOverrideEnabled);
  }, [data]);

  const save = useMutation({
    mutationFn: () =>
      saveAiConfig({
        driver,
        baseUrl,
        apiKey: touched ? apiKey : undefined,
        completionModel,
        embeddingBaseUrl,
        embeddingApiKey: embeddingTouched ? embeddingApiKey : undefined,
        embeddingModel,
        embeddingDimension,
        personalOverrideEnabled
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ai-config'] });
      setApiKey('');
      setTouched(false);
      setEmbeddingApiKey('');
      setEmbeddingTouched(false);
    }
  });

  const testConn = useMutation({ mutationFn: testAiConfig });

  const applyPreset = (p: typeof AI_PRESETS[number]) => {
    setDriver(p.driver);
    setBaseUrl(p.baseUrl);
    setCompletionModel(p.completionModel);
    setEmbeddingBaseUrl(p.baseUrl);
    setEmbeddingModel(p.embeddingModel);
    setEmbeddingDimension(p.embeddingDimension);
  };

  const { data: appSettings } = useQuery({
    queryKey: ['app-settings'],
    queryFn: getAppSettings
  });
  const saveOrganize = useMutation({
    mutationFn: () => saveAppSettings(organizeHour),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['app-settings'] })
  });
  useEffect(() => {
    if (typeof appSettings?.hour === 'number') setOrganizeHour(appSettings.hour);
  }, [appSettings]);

  const cfg = data?.config;

  return (
    <div className="single-pane">
      <h1 style={{ fontSize: 22, margin: '0 0 4px' }}>设置</h1>
      <p className="muted" style={{ marginTop: 0 }}>账户、登录与 AI 提供方配置。</p>

      <div className="home-card" style={{ marginTop: 16 }}>
        <div className="home-card-head"><span>账户</span></div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '4px 0' }}>
          <div className="rp-info-row"><span>姓名</span><b>{me.name}</b></div>
          <div className="rp-info-row"><span>邮箱</span><b>{me.email}</b></div>
          {me.isInstanceOwner && (
            <div className="rp-info-row"><span>角色</span><b>实例所有者</b></div>
          )}
        </div>
      </div>

      <div className="home-card" style={{ marginTop: 16 }}>
        <div className="home-card-head"><span>阅读偏好</span></div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '4px 0' }}>
          <label style={{ ...fieldStyle, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={fullWidth} onChange={onToggleFullWidth} />
            <span>知识库文章全宽显示（去掉 820px 宽度上限，铺满当前内容区）</span>
          </label>
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            右侧「大纲」面板不会被强制收起，你可以单独收起它，正文会随之变宽。也可在文章顶部「更多」菜单里切换全宽模式。此偏好保存在本机浏览器。
          </p>
        </div>
      </div>

      <AgentSettings />

      <div className="home-card" style={{ marginTop: 16 }}>
        <div className="home-card-head">
          <span><KeyRound size={14} style={{ verticalAlign: '-2px', marginRight: 6 }} />AI 提供方（个人覆盖）</span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 0' }}>
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            配置你自己的 API Key 与模型。<b>对话与向量化可以是两个不同的服务</b>，分别设置 Base URL 与密钥。密钥加密存储，永不明文返回；留空 Key 字段表示保留已存密钥。
            <br />
            <b>生效优先级：</b>个人覆盖 → 空间 → 知识库 → 实例默认。下方「实例级设置」由管理员维护，个人设置仅对你生效。当前驱动为 mock 时，问答与 AI 整理返回的是演示结果。
          </p>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <span className="muted" style={{ fontSize: 12 }}>一键预设：</span>
            {AI_PRESETS.map((p) => (
              <button key={p.label} className="ghost sm" onClick={() => applyPreset(p)}>{p.label}</button>
            ))}
            <span className="muted small" style={{ fontSize: 11 }}>仅填接口与模型，不覆盖你已输入的 Key。</span>
          </div>

          {driver === 'mock' && (
            <div style={{ fontSize: 12, padding: '8px 10px', borderRadius: 6, background: 'color-mix(in srgb, var(--warn) 14%, var(--surface))', color: 'var(--warn)' }}>
              当前为显式 Mock 模式：问答与 AI 整理返回演示结果，不会调用真实模型，连接测试也不会判定为真实可用。填好 Key 选择真实驱动后请保存并测试连接。
            </div>
          )}
          <p className="muted small" style={{ margin: 0 }}>
            local_only 空间本轮不提供真实本地模型：生成类能力显示“暂不可用”；确定性本地向量与检索仍可在不访问公网的前提下使用。
          </p>
          {testConn.data?.simulated && (
            <p className="error small" style={{ margin: 0 }}>连接测试由模拟服务响应，未验证真实连通性。</p>
          )}

          <label style={fieldStyle}>
            <span>驱动</span>
            <select style={inputStyle} value={driver} onChange={(e) => setDriver(e.target.value)}>
              {DRIVERS.map((d) => (
                <option key={d.value} value={d.value}>{d.label}</option>
              ))}
            </select>
          </label>

          <label style={fieldStyle}>
            <span>对话接口 Base URL（可选）</span>
            <input style={inputStyle} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.openai.com/v1" />
          </label>

          <label style={fieldStyle}>
            <span>对话接口 API Key</span>
            <input
              style={inputStyle}
              type="password"
              value={apiKey}
              onChange={(e) => { setApiKey(e.target.value); setTouched(true); }}
              placeholder={cfg?.hasApiKey ? `已配置（${cfg.apiKeyMasked}），留空保留` : '输入密钥'}
            />
          </label>

          <label style={fieldStyle}>
            <span>对话模型</span>
            <input style={inputStyle} value={completionModel} onChange={(e) => setCompletionModel(e.target.value)} placeholder="gpt-4o-mini" />
          </label>

          <label style={fieldStyle}>
            <span>向量化接口 Base URL（可选）</span>
            <input style={inputStyle} value={embeddingBaseUrl} onChange={(e) => setEmbeddingBaseUrl(e.target.value)} placeholder="留空则回退到实例默认；可与对话接口不同" />
          </label>

          <label style={fieldStyle}>
            <span>向量化接口 API Key</span>
            <input
              style={inputStyle}
              type="password"
              value={embeddingApiKey}
              onChange={(e) => { setEmbeddingApiKey(e.target.value); setEmbeddingTouched(true); }}
              placeholder={cfg?.embeddingHasApiKey ? `已配置（${cfg.embeddingApiKeyMasked}），留空保留` : '输入密钥（可与对话接口不同）'}
            />
          </label>

          <label style={fieldStyle}>
            <span>向量化模型</span>
            <input style={inputStyle} value={embeddingModel} onChange={(e) => setEmbeddingModel(e.target.value)} placeholder="text-embedding-3-small" />
          </label>

          <label style={fieldStyle}>
            <span>嵌入维度</span>
            <input
              style={inputStyle}
              type="number"
              value={embeddingDimension}
              onChange={(e) => setEmbeddingDimension(Number(e.target.value) || 1536)}
            />
          </label>

          <label style={{ ...fieldStyle, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <input
              type="checkbox"
              checked={personalOverrideEnabled}
              onChange={(e) => setPersonalOverrideEnabled(e.target.checked)}
            />
            <span>启用个人覆盖（关闭则回退到实例默认配置）</span>
          </label>

          {save.isError && (
            <div className="muted" style={{ color: 'var(--danger)', fontSize: 12 }}>
              保存失败：{(save.error as Error).message}
            </div>
          )}
          {save.isSuccess && !touched && (
            <div className="muted" style={{ color: 'var(--success)', fontSize: 12 }}>已保存。</div>
          )}

          {testConn.data && (
            <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ color: testConn.data.ok ? 'var(--success)' : 'var(--danger)' }}>
                {testConn.data.ok ? '连接正常' : '连接测试未通过'}
              </div>
              <div className="muted">
                对话：{testConn.data.chat.ok ? `${testConn.data.chat.latencyMs} ms` : (testConn.data.chat.error ?? '失败')}
              </div>
              <div className="muted">
                向量化：{testConn.data.embedding.ok
                  ? `${testConn.data.embedding.latencyMs} ms · ${testConn.data.embedding.dimension} 维`
                  : (testConn.data.embedding.error ?? '失败')}
              </div>
            </div>
          )}
          {testConn.isError && (
            <div style={{ color: 'var(--danger)', fontSize: 12 }}>测试失败：{(testConn.error as Error).message}</div>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <button className="ghost sm" disabled={save.isPending || isLoading} onClick={() => save.mutate()}>
              <Save size={14} /> {save.isPending ? '保存中…' : '保存'}
            </button>
            <button className="ghost sm" disabled={testConn.isPending} onClick={() => testConn.mutate()}>
              {testConn.isPending ? '测试中…' : '测试连接'}
            </button>
          </div>
        </div>
      </div>

      <div className="home-card" style={{ marginTop: 16 }}>
        <div className="home-card-head"><span>每日自动整理</span></div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '4px 0' }}>
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            系统在每天指定的时间，自动对当日有更新的全部笔记执行一次 AI 分析整理（嵌入、知识产物、Wiki 摘要等），无需手动触发。
          </p>
          <label style={fieldStyle}>
            <span>执行时间</span>
            <select style={inputStyle} value={organizeHour} onChange={(e) => setOrganizeHour(Number(e.target.value))}>
              {Array.from({ length: 24 }, (_, h) => h).map((h) => (
                <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>
              ))}
            </select>
          </label>
          <div>
            <button className="ghost sm" disabled={saveOrganize.isPending} onClick={() => saveOrganize.mutate()}>
              <Save size={14} /> {saveOrganize.isPending ? '保存中…' : '保存'}
            </button>
          </div>
          {saveOrganize.isSuccess && (
            <div className="muted" style={{ color: '#2e7d32', fontSize: 12 }}>
              已保存，将于每日 {String(organizeHour).padStart(2, '0')}:00 自动整理。
            </div>
          )}
        </div>
      </div>

      <div style={{ marginTop: 16 }}>
        <button className="ghost danger sm" onClick={onLogout}>
          <LogOut size={14} /> 退出登录
        </button>
      </div>
    </div>
  );
}
