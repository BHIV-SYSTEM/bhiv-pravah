'use client';

import React, { FormEvent, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, Database, Download, FileText, LockKeyhole, RefreshCw, Server } from 'lucide-react';
import { api, ApplicationLog, MonitoredApplication } from '../../services/api';

function formatBytes(value: number | null): string {
  if (value === null) return 'N/A';
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let amount = value / 1024;
  let unitIndex = 0;
  while (amount >= 1024 && unitIndex < units.length - 1) {
    amount /= 1024;
    unitIndex += 1;
  }
  return `${amount.toFixed(1)} ${units[unitIndex]}`;
}

function logTime(timestamp: string): string {
  const milliseconds = Number(timestamp) / 1_000_000;
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toLocaleString() : timestamp;
}

export default function ApplicationsMonitoring() {
  const [tokenInput, setTokenInput] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [requestVersion, setRequestVersion] = useState(0);
  const [selectedApplication, setSelectedApplication] = useState('');
  const [logs, setLogs] = useState<ApplicationLog[]>([]);
  const [logError, setLogError] = useState('');
  const [logsLoading, setLogsLoading] = useState(false);
  const [streamingApplicationId, setStreamingApplicationId] = useState('');
  const [liveStatus, setLiveStatus] = useState('idle');
  const [logSearch, setLogSearch] = useState('');
  const [streamFilter, setStreamFilter] = useState('all');
  const [historyLimit, setHistoryLimit] = useState(100);
  const [historyLookback, setHistoryLookback] = useState(60);
  const [autoScroll, setAutoScroll] = useState(true);
  const lastEventId = useRef('');
  const logEndRef = useRef<HTMLDivElement>(null);

  const applicationsQuery = useQuery({
    queryKey: ['application-monitoring', requestVersion],
    queryFn: () => api.getMonitoredApplications(accessToken),
    enabled: Boolean(accessToken),
    refetchInterval: 15000,
    retry: false,
  });

  const applications = applicationsQuery.data?.applications || [];
  const healthyCount = applications.filter((application) => application.status === 'healthy').length;
  const availableRps = applications
    .map((application) => application.requests_per_second)
    .filter((value): value is number => value !== null);
  const totalRps = availableRps.length
    ? availableRps.reduce((total, value) => total + value, 0)
    : null;
  const filteredLogs = logs.filter((log) =>
    (streamFilter === 'all' || log.stream === streamFilter)
    && (!logSearch || log.line.toLowerCase().includes(logSearch.toLowerCase()))
  );

  useEffect(() => {
    if (autoScroll) logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [autoScroll, logs]);

  useEffect(() => {
    if (!accessToken || !streamingApplicationId) return;
    const controller = new AbortController();
    let active = true;
    let failures = 0;

    const waitBeforeReconnect = (milliseconds: number) => new Promise<void>((resolve) => {
      const timeout = window.setTimeout(resolve, milliseconds);
      controller.signal.addEventListener('abort', () => {
        window.clearTimeout(timeout);
        resolve();
      }, { once: true });
    });

    const connect = async () => {
      while (active && !controller.signal.aborted) {
        try {
          setLiveStatus(failures ? 'reconnecting' : 'connecting');
          const response = await api.openApplicationLogStream(
            streamingApplicationId,
            accessToken,
            controller.signal,
            lastEventId.current || undefined,
          );
          if (!response.ok) {
            const body = await response.json().catch(() => null);
            const message = body?.detail || `Live log request failed (${response.status})`;
            setLogError(message);
            if (response.status !== 429 && response.status !== 502 && response.status !== 500) {
              setLiveStatus('error');
              return;
            }
            throw new Error(message);
          }
          if (!response.body) throw new Error('Live log response has no stream body');

          setLogError('');
          setLiveStatus('connected');
          failures = 0;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let retryStream = false;

          while (active && !controller.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let frameEnd = buffer.indexOf('\n\n');
            while (frameEnd !== -1) {
              const frame = buffer.slice(0, frameEnd);
              buffer = buffer.slice(frameEnd + 2);
              let eventType = 'message';
              let eventId = '';
              const dataLines: string[] = [];
              frame.split(/\r?\n/).forEach((line) => {
                if (line.startsWith('event:')) eventType = line.slice(6).trim();
                else if (line.startsWith('id:')) eventId = line.slice(3).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
              });

              if (eventId) lastEventId.current = eventId;
              if (dataLines.length && eventType === 'log') {
                try {
                  const log = JSON.parse(dataLines.join('\n')) as ApplicationLog;
                  setLogs((current) => {
                    if (
                      current.some((item) =>
                        item.timestamp === log.timestamp
                        && item.line === log.line
                        && item.stream === log.stream
                        && item.container === log.container
                      )
                    ) {
                      return current;
                    }
                    return [...current, log].slice(-500);
                  });
                } catch {
                  setLogError('Received an invalid live log event');
                }
              } else if (dataLines.length && eventType === 'error') {
                try {
                  setLogError(JSON.parse(dataLines.join('\n')).message || 'Live log source failed');
                } catch {
                  setLogError('Live log source failed');
                }
                retryStream = true;
                break;
              } else if (eventType === 'limit') {
                retryStream = true;
                break;
              }
              frameEnd = buffer.indexOf('\n\n');
            }
            if (retryStream) break;
          }
          failures += 1;
          if (active && !controller.signal.aborted) setLiveStatus('reconnecting');
        } catch (error) {
          if (!active || controller.signal.aborted) return;
          setLogError(error instanceof Error ? error.message : 'Live log connection failed');
          setLiveStatus('reconnecting');
          failures += 1;
        }

        if (active && !controller.signal.aborted) {
          await waitBeforeReconnect(Math.min(30000, 1000 * (2 ** Math.min(failures, 5))));
        }
      }
    };

    void connect();
    return () => {
      active = false;
      controller.abort();
    };
  }, [accessToken, streamingApplicationId]);

  const authorize = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const token = tokenInput.trim();
    if (!token) return;
    setAccessToken(token);
    setTokenInput('');
    setRequestVersion((version) => version + 1);
    setSelectedApplication('');
    setLogs([]);
    setLogError('');
    setStreamingApplicationId('');
    setLiveStatus('idle');
    lastEventId.current = '';
  };

  const signOut = () => {
    setAccessToken('');
    setSelectedApplication('');
    setLogs([]);
    setLogError('');
    setStreamingApplicationId('');
    setLiveStatus('idle');
    lastEventId.current = '';
  };

  const loadLogs = async (application: MonitoredApplication) => {
    setStreamingApplicationId('');
    setLiveStatus('idle');
    setSelectedApplication(application.id);
    setLogs([]);
    setLogError('');
    setLogsLoading(true);
    try {
      const response = await api.getApplicationLogs(
        application.id,
        accessToken,
        historyLimit,
        historyLookback,
      );
      setLogs(response.logs);
    } catch (error) {
      setLogError(error instanceof Error ? error.message : 'Unable to load application logs');
    } finally {
      setLogsLoading(false);
    }
  };

  const downloadLogs = () => {
    const content = filteredLogs
      .map((log) => `${logTime(log.timestamp)} [${log.container || 'unknown'}] [${log.stream || 'unknown'}] ${log.line}`)
      .join('\n');
    const objectUrl = URL.createObjectURL(new Blob([content], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = `${selectedApplication}-logs.txt`;
    link.click();
    URL.revokeObjectURL(objectUrl);
  };

  const startLiveLogs = (applicationId: string) => {
    setSelectedApplication(applicationId);
    setLogError('');
    setStreamingApplicationId(applicationId);
    setLiveStatus('connecting');
    lastEventId.current = '';
  };

  return (
    <div className="flex-1 flex flex-col gap-6 font-mono text-xs">
      <header className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-border/60">
        <div>
          <h2 className="text-xl font-bold font-sans tracking-tight flex items-center gap-2">
            <Server className="w-5 h-5 text-primary" />
            Application Monitoring
          </h2>
          <p className="text-xs text-muted-foreground mt-1 font-sans">
            Read-only metrics and authorized application logs from configured Prometheus and Loki sources.
          </p>
        </div>
        {accessToken ? (
          <button onClick={signOut} className="px-3 py-2 rounded-lg border border-border bg-secondary text-foreground">
            Lock monitoring
          </button>
        ) : null}
      </header>

      {!accessToken ? (
        <section className="premium-card max-w-2xl flex flex-col gap-4">
          <div className="flex items-start gap-3">
            <LockKeyhole className="w-5 h-5 text-primary mt-0.5" />
            <div>
              <h3 className="font-sans font-semibold text-sm">Authorized operator access</h3>
              <p className="text-muted-foreground font-sans mt-1">
                Enter your Pravah bearer token. Access is limited to applications that list your operator ID in their approved registry.
                The token stays in this page&apos;s memory and is cleared when you lock monitoring.
              </p>
            </div>
          </div>
          <form onSubmit={authorize} className="flex flex-col sm:flex-row gap-2">
            <input
              type="password"
              autoComplete="off"
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              placeholder="Bearer token"
              aria-label="Pravah bearer token"
              className="flex-1 min-w-0 px-3 py-2 rounded-lg border border-border bg-background text-foreground"
            />
            <button type="submit" className="px-4 py-2 rounded-lg bg-primary text-primary-foreground font-sans font-semibold">
              Unlock monitoring
            </button>
          </form>
          <p className="text-muted-foreground font-sans">
            The feature is disabled until an operator configures its approved registry and read-only data sources.
          </p>
        </section>
      ) : null}

      {accessToken && applicationsQuery.isLoading ? (
        <div className="premium-card text-muted-foreground">Loading application monitoring data...</div>
      ) : null}

      {accessToken && applicationsQuery.isError ? (
        <section role="alert" className="premium-card border-rose-500/40 text-rose-400">
          Monitoring request failed: {applicationsQuery.error.message}
        </section>
      ) : null}

      {accessToken && applicationsQuery.data ? (
        <>
          {applicationsQuery.data.status !== 'available' ? (
            <div className="premium-card text-amber-400">
              Prometheus metrics are {applicationsQuery.data.sources.prometheus}. Applications without source data remain unknown.
            </div>
          ) : null}
          <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <div className="premium-card flex flex-col gap-1">
              <span className="text-muted-foreground uppercase tracking-wider">Authorized applications</span>
              <span className="text-xl font-bold font-sans">{applications.length}</span>
            </div>
            <div className="premium-card flex flex-col gap-1">
              <span className="text-muted-foreground uppercase tracking-wider">Healthy applications</span>
              <span className="text-xl font-bold font-sans">{healthyCount}</span>
            </div>
            <div className="premium-card flex flex-col gap-1">
              <span className="text-muted-foreground uppercase tracking-wider">Requests / second</span>
              <span className="text-xl font-bold font-sans">{totalRps === null ? 'N/A' : totalRps.toFixed(2)}</span>
            </div>
            <div className="premium-card flex flex-col gap-1">
              <span className="text-muted-foreground uppercase tracking-wider">User analytics</span>
              <span className="text-xl font-bold font-sans">Not integrated</span>
            </div>
          </section>

          <section className="premium-card overflow-x-auto">
            <div className="flex items-center justify-between gap-3 mb-4">
              <h3 className="font-sans font-semibold text-sm flex items-center gap-2">
                <Activity className="w-4 h-4 text-primary" /> Approved applications
              </h3>
              <button
                onClick={() => applicationsQuery.refetch()}
                disabled={applicationsQuery.isFetching}
                className="flex items-center gap-2 px-3 py-2 rounded-lg border border-border bg-secondary"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${applicationsQuery.isFetching ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>
            <table className="w-full min-w-[760px] text-left">
              <thead className="text-muted-foreground border-b border-border">
                <tr>
                  <th className="py-2 pr-3">Application</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Targets</th>
                  <th className="py-2 pr-3">CPU cores</th>
                  <th className="py-2 pr-3">Memory</th>
                  <th className="py-2 pr-3">Requests/sec</th>
                  <th className="py-2 pr-3">User analytics</th>
                  <th className="py-2">Logs</th>
                </tr>
              </thead>
              <tbody>
                {applications.map((application) => (
                  <tr key={application.id} className="border-b border-border/50">
                    <td className="py-3 pr-3">
                      <div className="font-sans font-semibold text-foreground">{application.name}</div>
                      <div className="text-muted-foreground">{application.deployment}</div>
                    </td>
                    <td className="py-3 pr-3 capitalize">{application.status}</td>
                    <td className="py-3 pr-3">{application.monitored_targets ?? 'N/A'}</td>
                    <td className="py-3 pr-3">{application.cpu_cores?.toFixed(3) ?? 'N/A'}</td>
                    <td className="py-3 pr-3">{formatBytes(application.memory_bytes)}</td>
                    <td className="py-3 pr-3">{application.requests_per_second?.toFixed(2) ?? 'N/A'}</td>
                    <td className="py-3 pr-3">Not integrated</td>
                    <td className="py-3">
                      <button
                        onClick={() => loadLogs(application)}
                        className="flex items-center gap-1.5 px-2 py-1.5 rounded border border-border bg-secondary"
                      >
                        <FileText className="w-3.5 h-3.5" />
                        {logsLoading && selectedApplication === application.id ? 'Loading' : 'History'}
                      </button>
                    </td>
                  </tr>
                ))}
                {applications.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-muted-foreground">
                      No applications are authorized for this operator.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </section>

          {selectedApplication ? (
            <section className="premium-card flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="font-sans font-semibold text-sm flex items-center gap-2">
                  <Database className="w-4 h-4 text-primary" /> Application logs: {selectedApplication}
                </h3>
                <div className="flex flex-wrap items-center gap-2">
                  {streamingApplicationId === selectedApplication ? (
                    <>
                      <span className="text-muted-foreground capitalize">Live: {liveStatus}</span>
                      <button
                        onClick={() => {
                          setStreamingApplicationId('');
                          setLiveStatus('paused');
                        }}
                        className="px-3 py-2 rounded-lg border border-border bg-secondary"
                      >
                        Pause
                      </button>
                      <button
                        onClick={() => {
                          setStreamingApplicationId('');
                          setLiveStatus('idle');
                        }}
                        className="px-3 py-2 rounded-lg border border-border bg-secondary"
                      >
                        Stop
                      </button>
                    </>
                  ) : liveStatus === 'paused' ? (
                    <button
                      onClick={() => {
                        setStreamingApplicationId(selectedApplication);
                        setLiveStatus('connecting');
                      }}
                      className="px-3 py-2 rounded-lg border border-border bg-secondary"
                    >
                      Resume
                    </button>
                  ) : (
                    <button
                      onClick={() => startLiveLogs(selectedApplication)}
                      className="px-3 py-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
                    >
                      Start live
                    </button>
                  )}
                  <button
                    onClick={downloadLogs}
                    disabled={!filteredLogs.length}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg border border-border bg-secondary disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" /> Download
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="search"
                  value={logSearch}
                  onChange={(event) => setLogSearch(event.target.value)}
                  placeholder="Filter displayed log text"
                  className="flex-1 min-w-48 px-3 py-2 rounded-lg border border-border bg-background text-foreground"
                />
                <select
                  value={streamFilter}
                  onChange={(event) => setStreamFilter(event.target.value)}
                  aria-label="Filter logs by output stream"
                  className="px-3 py-2 rounded-lg border border-border bg-background text-foreground"
                >
                  <option value="all">All streams</option>
                  <option value="stdout">stdout</option>
                  <option value="stderr">stderr</option>
                </select>
                {!streamingApplicationId ? (
                  <>
                    <select
                      value={historyLimit}
                      onChange={(event) => setHistoryLimit(Number(event.target.value))}
                      aria-label="Maximum historical log lines"
                      className="px-3 py-2 rounded-lg border border-border bg-background text-foreground"
                    >
                      <option value={100}>100 lines</option>
                      <option value={500}>500 lines</option>
                      <option value={1000}>1,000 lines</option>
                    </select>
                    <select
                      value={historyLookback}
                      onChange={(event) => setHistoryLookback(Number(event.target.value))}
                      aria-label="Historical log time range"
                      className="px-3 py-2 rounded-lg border border-border bg-background text-foreground"
                    >
                      <option value={15}>15 minutes</option>
                      <option value={60}>1 hour</option>
                      <option value={180}>3 hours</option>
                      <option value={360}>6 hours</option>
                    </select>
                    <button
                      onClick={() => {
                        const application = applications.find((item) => item.id === selectedApplication);
                        if (application) void loadLogs(application);
                      }}
                      disabled={logsLoading}
                      className="px-3 py-2 rounded-lg border border-border bg-secondary disabled:opacity-50"
                    >
                      Refresh history
                    </button>
                  </>
                ) : null}
                <label className="flex items-center gap-2 text-muted-foreground">
                  <input type="checkbox" checked={autoScroll} onChange={(event) => setAutoScroll(event.target.checked)} />
                  Auto-scroll
                </label>
              </div>
              {logError ? <p role="alert" className="text-rose-400">{logError}</p> : null}
              {logsLoading ? <p className="text-muted-foreground">Loading bounded log history...</p> : null}
              {!logsLoading && !logError && !filteredLogs.length ? (
                <p className="text-muted-foreground">No logs are available in the configured retention window.</p>
              ) : null}
              {filteredLogs.length ? (
                <div className="max-h-[480px] overflow-auto rounded-lg bg-black/40 p-3">
                  {filteredLogs.map((log, index) => (
                    <div key={`${log.timestamp}-${index}`} className="grid grid-cols-1 lg:grid-cols-[200px_1fr] gap-2 py-1 border-b border-white/5">
                      <div className="flex flex-col text-muted-foreground">
                        <time>{logTime(log.timestamp)}</time>
                        <span>{log.container || 'unknown container'}</span>
                        <span>{log.stream || 'unknown'}</span>
                      </div>
                      <pre className="whitespace-pre-wrap break-all text-foreground">{log.line}</pre>
                    </div>
                  ))}
                  <div ref={logEndRef} />
                </div>
              ) : null}
              <p className="text-muted-foreground">
                History is limited to 100 lines from the previous 60 minutes. Live streams are limited to 15 minutes per connection and reconnect with the last event cursor.
              </p>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
