import React from 'react';
import { getCurrentLocale } from '../lib/i18n';
import { mcpClient } from '../lib/mcp-client';

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      const isEn = getCurrentLocale() === 'en';
      const isLoopbackConsole = mcpClient.isLoopbackConsole();
      return (
        <div
          style={{
            minHeight: '100vh',
            padding: 24,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'var(--bg-0, #f6f7f9)',
            color: 'var(--text-1, #111827)',
          }}
        >
          <div
            style={{
              maxWidth: 460,
              width: '100%',
              background: 'var(--bg-1, #fff)',
              border: '1px solid rgba(239, 68, 68, 0.45)',
              borderRadius: 12,
              padding: 18,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ fontWeight: 700, fontSize: 15, color: '#ef4444' }}>
              {isEn ? 'Colab GPU Panel Render Error' : 'Colab GPU 面板渲染异常'}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-2, #4b5563)', wordBreak: 'break-word' }}>
              {this.state.error.message || (isEn ? 'Unknown UI error' : '未知界面错误')}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-3, #6b7280)' }}>
              {isLoopbackConsole
                ? isEn
                  ? 'Tip: If you just upgraded the plugin, the host may still be running a cached backend process. Restart your MCP host session (Codex / DSH) and refresh this page.'
                  : '提示：若刚刚更新过插件，可能是缓存的服务端旧进程返回的字段格式不一致；请重启当前宿主（Codex / DSH）MCP 会话并刷新此页面。'
                : isEn
                  ? 'Tip: If you just upgraded the plugin, the host may still be running a cached backend process. Reload the panel or toggle agy-colab in Plugins Manager.'
                  : '提示：若刚刚更新过插件，可能是缓存的服务端旧进程返回的字段格式不一致；点击刷新或重开面板即可。'}
            </div>
            <div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => window.location.reload()}
              >
                {isEn ? '↻ Reload' : '↻ 刷新重试'}
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
