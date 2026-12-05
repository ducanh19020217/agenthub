import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import Markdown from 'react-markdown';
import { createTask, getProjects, getTasks, getConfig, getModelOptions, getOpenProjectSources, getEffectiveConfig } from '../api/client';
import { TaskLevel } from '../types/api';
import { ArrowLeft, Eye, Edit3, Plus, AlertCircle } from 'lucide-react';
import { useLocale } from '../context/LocaleContext';
import { useTour } from '../components/tour/TourContext';
import { ImageSourceOrderList } from '../components/ImageSourceOrderList';

export const CreateTaskPage: React.FC = () => {
  const { t } = useLocale();
  const { suggestModalTour } = useTour();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [projectId, setProjectId] = useState('');
  const [slug, setSlug] = useState('');
  const [title, setTitle] = useState('');
  const [externalRef, setExternalRef] = useState('');
  const [level, setLevel] = useState<TaskLevel>('easy');
  const [body, setBody] = useState('');
  const [selectedDeps, setSelectedDeps] = useState<string[]>([]);
  const [startImmediately, setStartImmediately] = useState(false);
  const [modelChain, setModelChain] = useState<string[]>([]);
  const [assetOverrideOrder, setAssetOverrideOrder] = useState(false);
  const [assetSize, setAssetSize] = useState('');
  const [assetFormat, setAssetFormat] = useState<'' | 'png' | 'jpg' | 'webp'>('');
  const [kind, setKind] = useState<'code' | 'asset'>('code');
  const [createTicket, setCreateTicket] = useState(false);
  const [activeTab, setActiveTab] = useState<'edit' | 'preview'>('edit');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [mergeWarning, setMergeWarning] = useState<string | null>(null);
  const [createdTaskId, setCreatedTaskId] = useState<string | null>(null);
  React.useEffect(() => {
    suggestModalTour('modal-create-task');
  }, [suggestModalTour]);

  const { data: projects = [] } = useQuery({
    queryKey: ['projects'],
    queryFn: getProjects,
  });

  const { data: allTasks = [] } = useQuery({
    queryKey: ['tasks'],
    queryFn: () => getTasks(),
  });
  const { data: config } = useQuery({ queryKey: ['config'], queryFn: getConfig });
  const { data: modelOptions } = useQuery({ queryKey: ['model-options'], queryFn: getModelOptions });
  const { data: openProjectSources = [] } = useQuery({ queryKey: ['openproject-sources'], queryFn: getOpenProjectSources });
  const selectedProject = projects.find((project) => project.id === projectId);
  const { data: effectiveConfig } = useQuery({ queryKey: ['effective-config', projectId], queryFn: () => getEffectiveConfig(projectId), enabled: Boolean(projectId) });
  const imageAvailable = modelOptions?.imageSupport?.available === true;
  const assetEnabled = effectiveConfig?.assets?.enabled?.value === true;
  const defaultImageModelChain = modelOptions?.defaultImageModelChain?.length ? modelOptions.defaultImageModelChain : ['image:agy:gemini-nano-banana-2.1', 'image:codex:gpt-image'];
  const openProject = selectedProject?.settings?.openproject;
  const openProjectSource = openProject?.sourceId ? openProjectSources.find((source) => source.id === openProject.sourceId) : undefined;
  const modelSuggestions = React.useMemo(() => {
    if (modelOptions?.models) {
      return modelOptions.models.filter((m) => m.available && !m.unavailable).map((m) => m.id);
    }
    return modelOptions?.suggestions?.length ? modelOptions.suggestions : [];
  }, [modelOptions]);

  const unavailableModels = React.useMemo(() => {
    const set = new Set<string>();
    if (modelOptions?.models) {
      for (const m of modelOptions.models) {
        if (!m.available || m.unavailable) set.add(m.id);
      }
    }
    return set;
  }, [modelOptions]);

  const unavailableConfiguredModels = React.useMemo(() => {
    const configuredList = modelChain.length > 0
      ? modelChain
      : (level === 'hard' ? config?.modelChainHard : config?.modelChainEasy) || [];
    return configuredList.filter((m) => unavailableModels.has(m));
  }, [modelChain, level, config, unavailableModels]);

  const unverifiedModels = React.useMemo(() => {
    const set = new Set<string>();
    for (const model of modelOptions?.models || []) {
      if (model.available && !model.unavailable && model.runVerified === false) set.add(model.id);
    }
    return set;
  }, [modelOptions]);

  const unverifiedConfiguredModels = React.useMemo(() => {
    const configuredList = modelChain.length > 0
      ? modelChain
      : (level === 'hard' ? config?.modelChainHard : config?.modelChainEasy) || [];
    return configuredList.filter((model) => unverifiedModels.has(model));
  }, [modelChain, level, config, unverifiedModels]);

  // Set default project when loaded
  React.useEffect(() => {
    setCreateTicket(false);
  }, [projectId]);

  React.useEffect(() => {
    if (projects.length > 0 && !projectId) {
      setProjectId(projects[0].id);
    }
  }, [projects, projectId]);

  const mutation = useMutation({
    mutationFn: createTask,
    onSuccess: (newTask) => {
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      queryClient.invalidateQueries({ queryKey: ['status'] });
      if (newTask.mergeWarning) {
        setMergeWarning(newTask.mergeWarning);
        setCreatedTaskId(newTask.id);
      } else {
        navigate(`/tasks/${encodeURIComponent(newTask.id.replace('/', '~'))}`);
      }
    },
    onError: (err: any) => {
      setErrorMsg(err.message || t('createTask.createError'));
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setMergeWarning(null);
    setCreatedTaskId(null);

    if (!projectId) {
      setErrorMsg(t('createTask.selectProjectError'));
      return;
    }
    if (!slug.trim()) {
      setErrorMsg(t('createTask.slugError'));
      return;
    }
    if (!title.trim()) {
      setErrorMsg(t('createTask.titleError'));
      return;
    }
    if (kind === 'asset' && assetSize && !/^\d{1,5}x\d{1,5}$/.test(assetSize)) {
      setErrorMsg(t('createTask.assetSizeInvalid'));
      return;
    }

    mutation.mutate({
      project: projectId,
      slug: slug.trim(),
      title: title.trim(),
      externalRef: externalRef.trim() || undefined,
      level,
      body: body.trim(),
      dependsOn: selectedDeps,
      ...((kind === 'asset' ? assetOverrideOrder && modelChain.length > 0 : modelChain.length > 0) ? { modelChain } : {}),
      ...(kind === 'asset' ? { kind: 'asset' as const } : {}),
      ...(kind === 'asset' && assetSize ? { assetSize } : {}),
      ...(kind === 'asset' && assetFormat ? { assetFormat } : {}),
      start: startImmediately,
      createTicket: createTicket ? (openProject?.sourceId ? { sourceId: openProject.sourceId } : {}) : undefined,
    });
  };

  const toggleDep = (depId: string) => {
    setSelectedDeps((prev) =>
      prev.includes(depId) ? prev.filter((id) => id !== depId) : [...prev, depId],
    );
  };

  return (
    <div data-tour="modal-create-task" className="max-w-4xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center gap-4">
        <button
          type="button"
          onClick={() => navigate('/tasks')}
          aria-label={t('common.back')}
          title={t('common.back')}
          className="p-2 rounded-lg text-[var(--t-text-3)] hover:text-[var(--t-text)] hover:bg-[var(--t-surface-2)] cursor-pointer"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t('createTask.title')}</h1>
          <p className="text-sm text-[var(--t-text-3)]">
            {t('createTask.subtitle')}
          </p>
        </div>
      </div>

      {errorMsg && (
        <div className="p-4 rounded-lg bg-[color-mix(in_srgb,var(--t-crit)_15%,transparent)] text-[var(--t-crit)] text-sm border border-[var(--t-crit)]">
          {errorMsg}
        </div>
      )}
      {mergeWarning && createdTaskId && (
        <div role="alert" className="p-4 rounded-lg bg-[color-mix(in_srgb,var(--t-warn)_15%,transparent)] text-[var(--t-warn)] text-sm border border-[var(--t-warn)]">
          <p className="font-semibold">{t('createTask.mergeWarningTitle')}</p>
          <p className="mt-1">{mergeWarning}</p>
          <button
            type="button"
            onClick={() => navigate(`/tasks/${encodeURIComponent(createdTaskId.replace('/', '~'))}`)}
            className="mt-2 underline cursor-pointer"
          >
            {t('createTask.openCreatedTask')}
          </button>
        </div>
      )}

      {/* Form */}
      <form onSubmit={handleSubmit} className="space-y-6">
        <div className="bg-[var(--t-surface)] rounded-xl border border-[var(--t-border)] p-6 space-y-6 shadow-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* Project */}
            <div>
              <label className="block text-xs font-semibold text-[var(--t-text)] uppercase tracking-wider mb-2">
                {t('createTask.projectLabel')}
              </label>
              <select
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                className="w-full text-sm rounded-lg border border-[var(--t-border)] bg-[var(--t-surface-2)] px-3 py-2 text-[var(--t-text)] focus:outline-none focus:ring-2 focus:ring-[var(--t-accent)]"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.id})
                  </option>
                ))}
              </select>
            </div>

            {/* Slug */}
            <div>
              <label className="block text-xs font-semibold text-[var(--t-text)] uppercase tracking-wider mb-2">
                {t('createTask.slugLabel')}
              </label>
              <input
                type="text"
                placeholder={t('createTask.slugPlaceholder')}
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                className="w-full text-sm rounded-lg border border-[var(--t-border)] bg-[var(--t-surface-2)] px-3 py-2 text-[var(--t-text)] focus:outline-none focus:ring-2 focus:ring-[var(--t-accent)]"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-[var(--t-text)] uppercase tracking-wider mb-2">{t('createTask.kindLabel')}</label>
            <div className="flex gap-4 text-sm">
              <label className="flex items-center gap-2"><input type="radio" name="task-kind" checked={kind === 'code'} onChange={() => { setKind('code'); setModelChain([]); }} /> Code</label>
              <label className={`flex items-center gap-2 ${assetEnabled && imageAvailable ? '' : 'opacity-50'}`}><input aria-label="Asset" type="radio" name="task-kind" checked={kind === 'asset'} disabled={!assetEnabled || !imageAvailable} onChange={() => { setKind('asset'); setModelChain([]); setAssetOverrideOrder(false); }} /> Asset</label>
            </div>
            {kind === 'asset' && <div className="mt-3 space-y-3">
              <div className="space-y-2 text-xs">
                <label className="flex items-center gap-2"><input type="radio" name="asset-order-override" checked={!assetOverrideOrder} onChange={() => setAssetOverrideOrder(false)} />{t('createTask.assetUseProjectOrder')}</label>
                <label className="flex items-center gap-2"><input type="radio" name="asset-order-override" checked={assetOverrideOrder} onChange={() => { if (!assetOverrideOrder) { const knownIds = new Set((modelOptions?.imageModels || []).map((source) => source.id)); const projectChain = (selectedProject?.settings?.assets?.modelChain || []).filter((id) => knownIds.has(id)); setModelChain(projectChain.length ? projectChain : defaultImageModelChain); } setAssetOverrideOrder(true); }} />{t('createTask.assetOverrideOrder')}</label>
                <p className="text-xs text-[var(--t-text-3)]">{t('projects.assetsOrderExplanation')}</p>
                {assetOverrideOrder && <ImageSourceOrderList sources={modelOptions?.imageModels || []} value={modelChain} onChange={setModelChain} emptyWarning={t('projects.assetsNoSourceEnabled')} moveUpLabel={t('projects.assetsMoveUp')} moveDownLabel={t('projects.assetsMoveDown')} toggleLabel={(name) => t('projects.assetsToggleSource', { name })} accountsLabel={(count) => t('projects.assetsUsableAccounts', { count })} />}
              </div>
              <label className="block text-xs">{t('createTask.assetSize')}<input aria-label={t('createTask.assetSize')} className="mt-1 w-full rounded border border-[var(--t-border)] bg-[var(--t-surface-2)] p-2" placeholder={t('createTask.assetSizePlaceholder')} value={assetSize} onChange={(event) => setAssetSize(event.target.value)} /></label>
              {assetSize && !/^\d{1,5}x\d{1,5}$/.test(assetSize) && <p role="alert" className="text-xs text-[var(--t-crit)]">{t('createTask.assetSizeInvalid')}</p>}
              <label className="block text-xs">{t('createTask.assetFormat')}<select aria-label={t('createTask.assetFormat')} className="mt-1 w-full rounded border border-[var(--t-border)] bg-[var(--t-surface-2)] p-2" value={assetFormat} onChange={(event) => setAssetFormat(event.target.value as typeof assetFormat)}><option value="">{t('createTask.assetFormatPlaceholder')}</option><option value="png">PNG</option><option value="jpg">JPG</option><option value="webp">WebP</option></select></label>
            </div>}
          </div>

          {/* Title */}
          <div>
            <label className="block text-xs font-semibold text-[var(--t-text)] uppercase tracking-wider mb-2">
                {t('createTask.titleLabel')}
            </label>
            <input
              type="text"
                placeholder={t('createTask.titlePlaceholder')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full text-sm rounded-lg border border-[var(--t-border)] bg-[var(--t-surface-2)] px-3 py-2 text-[var(--t-text)] focus:outline-none focus:ring-2 focus:ring-[var(--t-accent)]"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-[var(--t-text)] uppercase tracking-wider mb-2">
              {t('createTask.externalRefLabel')}
            </label>
            <input
              type="text"
              placeholder={t('createTask.externalRefPlaceholder')}
              value={externalRef}
              onChange={(e) => setExternalRef(e.target.value)}
              className="w-full text-sm rounded-lg border border-[var(--t-border)] bg-[var(--t-surface-2)] px-3 py-2 text-[var(--t-text)] focus:outline-none focus:ring-2 focus:ring-[var(--t-accent)]"
            />
          </div>

          {/* Level */}
          <div data-tour="task-difficulty">
            <label className="block text-xs font-semibold text-[var(--t-text)] uppercase tracking-wider mb-2">
                {t('createTask.complexityLabel')}
            </label>
            <div className="flex gap-4">
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <input
                  type="radio"
                  name="level"
                  value="easy"
                  checked={level === 'easy'}
                  onChange={() => setLevel('easy')}
                  className="text-[var(--t-accent)] focus:ring-[var(--t-accent)]"
                />
                <span>{t('createTask.easyDesc')}</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer text-sm">
                <input
                  type="radio"
                  name="level"
                  value="hard"
                  checked={level === 'hard'}
                  onChange={() => setLevel('hard')}
                  className="text-[var(--t-accent)] focus:ring-[var(--t-accent)]"
                />
                <span>{t('createTask.hardDesc')}</span>
              </label>
            </div>
          </div>

          {/* Dependencies (dependsOn) */}
          {kind === 'code' && <div>
            <label className="block text-xs font-semibold text-[var(--t-text)] uppercase tracking-wider mb-2">{t('createTask.modelChainLabel')}</label>
            <input
              aria-label={t('createTask.modelChainLabel')}
              value={modelChain.join(', ')}
              onChange={(e) => {
                const next = e.target.value.split(',').map((model) => model.trim()).filter(Boolean);
                if (next[0] && unavailableModels.has(next[0])) return;
                setModelChain(next);
              }}
              list="create-task-model-suggestions"
              placeholder={(level === 'hard' ? config?.modelChainHard : config?.modelChainEasy)?.join(', ') || 'gemini-4-hydrogen-medium, codex:gpt-5.6-luna'}
              className="w-full text-sm font-mono rounded-lg border border-[var(--t-border)] bg-[var(--t-surface-2)] px-3 py-2 text-[var(--t-text)]"
            />
            <datalist id="create-task-model-suggestions">{modelSuggestions.map((model) => <option key={model} value={model} />)}</datalist>
            <p className="text-[11px] text-[var(--t-text-3)] mt-1">{t('createTask.modelChainHint')}</p>
            {unavailableConfiguredModels.length > 0 && (
              <div
                className="mt-1.5 text-xs text-[var(--t-crit)] flex items-center gap-1 font-medium"
                data-testid="model-unavailable-warning"
              >
                <AlertCircle className="w-3.5 h-3.5 text-[var(--t-crit)] shrink-0" />
                <span>{t('models.unavailableWarning')} ({unavailableConfiguredModels.join(', ')})</span>
              </div>
            )}
            {unverifiedConfiguredModels.length > 0 && unavailableConfiguredModels.length === 0 && (
              <div
                className="mt-1.5 text-xs text-[var(--t-warn)] flex items-center gap-1 font-medium"
                data-testid="model-unverified-warning"
              >
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span>{t('models.unverifiedRunWarning')} ({unverifiedConfiguredModels.join(', ')})</span>
              </div>
            )}
          </div>}

          {/* Dependencies (dependsOn) */}
          <div>
            <label className="block text-xs font-semibold text-[var(--t-text)] uppercase tracking-wider mb-2">
              {t('createTask.depsLabel')}
            </label>
            {allTasks.length === 0 ? (
              <p className="text-xs text-[var(--t-text-3)]">{t('createTask.noDepsAvailable')}</p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto p-3 rounded-lg border border-[var(--t-border)] bg-[var(--t-surface-2)]">
                {allTasks.map((t) => (
                  <label
                    key={t.id}
                    className="flex items-center gap-2 text-xs text-[var(--t-text)] cursor-pointer p-1.5 rounded hover:bg-[var(--t-surface-2)]"
                  >
                    <input
                      type="checkbox"
                      checked={selectedDeps.includes(t.id)}
                      onChange={() => toggleDep(t.id)}
                      className="rounded text-[var(--t-accent)] focus:ring-[var(--t-accent)]"
                    />
                    <span className="font-mono text-[var(--t-text-3)]">[{t.projectId}]</span>
                    <span className="font-medium truncate">{t.title}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          {/* Body with Markdown Live Preview */}
          <div className="space-y-2">
            {kind === 'asset' && <p className="text-xs text-[var(--t-text-3)]">{t('createTask.assetBodyHint')}</p>}
            <div className="flex items-center justify-between">
              <label className="block text-xs font-semibold text-[var(--t-text)] uppercase tracking-wider">
                {t('createTask.bodyLabel')}
              </label>
              <div className="flex items-center gap-1 bg-[var(--t-surface-2)] p-0.5 rounded-lg text-xs font-medium">
                <button
                  type="button"
                  onClick={() => setActiveTab('edit')}
                  className={`flex items-center gap-1 px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                    activeTab === 'edit'
                      ? 'bg-[var(--t-surface-2)] text-[var(--t-text)] shadow-xs'
                      : 'text-[var(--t-text-3)]'
                  }`}
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  <span>{t('createTask.tabEdit')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('preview')}
                  className={`flex items-center gap-1 px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                    activeTab === 'preview'
                      ? 'bg-[var(--t-surface-2)] text-[var(--t-text)] shadow-xs'
                      : 'text-[var(--t-text-3)]'
                  }`}
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>{t('createTask.tabPreview')}</span>
                </button>
              </div>
            </div>

            {activeTab === 'edit' ? (
              <textarea
                rows={10}
                placeholder={t('createTask.bodyPlaceholder')}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                className="w-full text-sm font-mono rounded-lg border border-[var(--t-border)] bg-[var(--t-surface-2)] p-3 text-[var(--t-text)] focus:outline-none focus:ring-2 focus:ring-[var(--t-accent)]"
              />
            ) : (
              <div className="min-h-[240px] p-4 rounded-lg border border-[var(--t-border)] bg-[var(--t-surface-2)] prose prose-invert max-w-none text-sm">
                {body.trim() ? (
                  <Markdown>{body}</Markdown>
                ) : (
                  <p className="text-[var(--t-text-3)] italic">{t('createTask.bodyEmptyPreview')}</p>
                )}
              </div>
            )}
          </div>

          {/* Start immediately option */}
          <div className="pt-2">
            <label className="flex items-center gap-2 cursor-pointer text-sm">
              <input
                type="checkbox"
                checked={startImmediately}
                onChange={(e) => setStartImmediately(e.target.checked)}
                className="rounded text-[var(--t-accent)] focus:ring-[var(--t-accent)]"
              />
              <span className="font-medium text-[var(--t-text)]">
                {t('createTask.startImmediately')}
              </span>
            </label>
          </div>
          {openProject?.enabled && openProjectSource && (
            <label className="flex items-center gap-2 cursor-pointer text-sm">
              <input type="checkbox" checked={createTicket} onChange={(e) => setCreateTicket(e.target.checked)} className="rounded text-[var(--t-accent)] focus:ring-[var(--t-accent)]" />
              <span className="font-medium text-[var(--t-text)]">{t('createTask.createOpenProjectTicket')} ({openProjectSource.id})</span>
            </label>
          )}
        </div>

        {/* Action Buttons */}
        <div className="flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => navigate('/tasks')}
            className="px-4 py-2 text-sm font-medium rounded-lg border border-[var(--t-border)] bg-[var(--t-surface-2)] text-[var(--t-text)] hover:bg-[var(--t-surface-2)] cursor-pointer"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={mutation.isPending}
            className="px-5 py-2 text-sm font-medium rounded-lg bg-[var(--t-accent)] hover:bg-[var(--t-accent-hover)] text-[var(--t-on-accent)] shadow-xs inline-flex items-center gap-2 cursor-pointer disabled:opacity-50"
          >
            {mutation.isPending ? (
              t('createTask.creatingBtn')
            ) : (
              <>
                <Plus className="w-4 h-4" />
                <span>{t('createTask.createBtn')}</span>
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
};
