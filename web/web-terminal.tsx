import { onVisibleResume } from './resume';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

export function WebTerminal({
  asset,
  token,
  fontSize,
  report,
  onConnection,
}: {
  asset: string;
  token?: string;
  fontSize: number;
  report: (message: string) => void;
  onConnection: (online: boolean) => void;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const [scrollback, setScrollback] = useState<'latest' | 'history' | 'unread'>('latest');
  const controls = useRef<{
    update: (size: number, token?: string) => void;
    jumpToLatest: () => void;
  }>(undefined);
  // Never expose a pending render's lease to an already-open socket.
  useLayoutEffect(() => controls.current?.update(fontSize, token), [fontSize, token]);
  useEffect(() => {
    let leaseToken = token;
    const terminal = new Terminal({
      fontSize,
      fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
      cursorBlink: true,
      scrollback: 5000,
      theme: {
        background: '#101821',
        foreground: '#d7e0e9',
        cursor: '#78d6bd',
        selectionBackground: '#35536b',
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(mount.current!);
    // Rendering also covers buffer resets and resizes without a scroll event.
    let position: typeof scrollback = 'latest';
    const updatePosition = (next: typeof scrollback) => {
      if (position === next) return;
      position = next;
      setScrollback(next);
    };
    const viewport = terminal.onRender(() => {
      const { viewportY, baseY } = terminal.buffer.active;
      if (viewportY >= baseY) updatePosition('latest');
      else if (position === 'latest') updatePosition('history');
    });
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/terminal/${encodeURIComponent(asset)}`;
    let socket: WebSocket | undefined;
    let retry: number | undefined;
    let connectionTimer: number | undefined;
    let reconnectDelay = 1000;
    let lastSize: { cols: number; rows: number } | undefined;
    const resize = () => {
      fit.fit();
      if (socket?.readyState !== WebSocket.OPEN || !leaseToken) return;
      const { cols, rows } = terminal;
      if (lastSize?.cols === cols && lastSize.rows === rows) return;
      socket.send(JSON.stringify({ type: 'resize', leaseToken, cols, rows }));
      lastSize = { cols, rows };
    };
    const syncInput = () => {
      lastSize = undefined;
      terminal.options.disableStdin = socket?.readyState !== WebSocket.OPEN || !leaseToken;
      if (socket?.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: 'lease', leaseToken: leaseToken ?? null }));
      resize();
    };
    controls.current = {
      update(size, nextToken) {
        if (terminal.options.fontSize !== size) terminal.options.fontSize = size;
        if (leaseToken === nextToken) return resize();
        leaseToken = nextToken;
        syncInput();
      },
      jumpToLatest() {
        terminal.scrollToBottom();
        terminal.focus();
      },
    };
    const encoder = new TextEncoder();
    const scratch = new Uint8Array(64 * 1024);
    function outputBytes(text: string) {
      let bytes = 0;
      // encodeInto stops before a partial code point; read counts UTF-16 units.
      while (text.length) {
        const { read, written } = encoder.encodeInto(text, scratch);
        bytes += written;
        if (read === text.length) break;
        text = text.slice(read);
      }
      return bytes;
    }
    const connect = () => {
      if (socket && socket.readyState < WebSocket.CLOSING) return;
      clearTimeout(retry);
      clearTimeout(connectionTimer);
      const connection = new WebSocket(url);
      socket = connection;
      onConnection(false);
      syncInput();
      connection.onopen = () => {
        if (socket !== connection) return;
        clearTimeout(connectionTimer);
        connectionTimer = window.setTimeout(() => {
          if (socket === connection && connection.readyState === WebSocket.OPEN)
            reconnectDelay = 1000;
        }, 5000);
        syncInput();
        onConnection(true);
      };
      connection.onmessage = (event) => {
        if (socket !== connection) return;
        let message: { type?: string; text?: string; message?: string } | null;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!message || typeof message !== 'object') return;
        const { text } = message;
        if (message.type === 'snapshot' && typeof text === 'string') {
          updatePosition('latest');
          terminal.reset();
          terminal.write(text.replace(/\n\s*$/, '').replace(/\r?\n/g, '\r\n'));
        }
        if (message.type === 'output' && typeof text === 'string') {
          if (text && position === 'history') updatePosition('unread');
          terminal.write(text, () => {
            if (socket === connection && connection.readyState === WebSocket.OPEN)
              connection.send(
                JSON.stringify({
                  type: 'ack',
                  bytes: outputBytes(text),
                }),
              );
          });
        }
        if (message.type === 'error' && typeof message.message === 'string')
          report(message.message);
      };
      const disconnected = () => {
        if (socket !== connection) return;
        clearTimeout(connectionTimer);
        socket = undefined;
        syncInput();
        onConnection(false);
        retry = window.setTimeout(connect, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, 8000);
      };
      connection.onclose = disconnected;
      connectionTimer = window.setTimeout(() => {
        if (socket !== connection || connection.readyState !== WebSocket.CONNECTING) return;
        // Invalidate first: close() may deliver its event after the next attempt starts.
        disconnected();
        connection.close();
      }, 15_000);
    };
    connect();
    const stopResume = onVisibleResume(connect);
    const subscription = terminal.onData((text) => {
      if (socket?.readyState === WebSocket.OPEN && leaseToken)
        socket.send(JSON.stringify({ type: 'input', text, leaseToken }));
    });
    const observer = new ResizeObserver(resize);
    observer.observe(mount.current!);
    return () => {
      stopResume();
      clearTimeout(retry);
      clearTimeout(connectionTimer);
      controls.current = undefined;
      viewport.dispose();
      observer.disconnect();
      subscription.dispose();
      const connection = socket;
      socket = undefined;
      connection?.close();
      terminal.dispose();
    };
  }, [asset]);
  return (
    <>
      <div
        className="terminal-container"
        ref={mount}
        data-testid="terminal"
        data-font-size={fontSize}
      />
      {scrollback !== 'latest' && (
        <button
          type="button"
          className="terminal-latest"
          onClick={() => controls.current?.jumpToLatest()}
        >
          {scrollback === 'unread' && '有新输出 · '}↓ 回到最新输出
        </button>
      )}
    </>
  );
}
