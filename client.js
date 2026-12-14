window.__ModuleLoader__.load({
  id: '@local/dsh-media-input',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const MEDIA_MIME = /^(audio|video)\//i;
    const MEDIA_EXT = /\.(aac|ac3|aif|aiff|amr|ape|asf|avi|caf|flac|l16|m4a|m4b|m4v|mj2|mkv|mov|mp3|mp4|mpeg|mpg|m2ts|mts|oga|ogg|ogv|opus|wav|w64|wavpack|webm|wma|wmv|3gp|3g2)$/i;

    function isMedia(file) {
      return Boolean(file && (MEDIA_MIME.test(file.type || '') || MEDIA_EXT.test(file.name || '')));
    }

    function isVideo(file) {
      return /^video\//i.test(file?.type || '') || /\.(asf|avi|m4v|mj2|mkv|mov|mp4|mpeg|mpg|m2ts|mts|ogv|webm|wma|wmv|3gp|3g2)$/i.test(file?.name || '');
    }

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes)) return '';
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
      return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    }

    function useMediaAttachments(conversation, useInput) {
      const input = useInput((value) => value);
      const ids = input?.attachmentIds || [];
      const attachments = conversation?.resolveDraftAttachments?.(ids) || [];
      return { attachments: attachments.filter((attachment) => isMedia(attachment.file)), input };
    }

    function MediaButton({ conversation, sessionId, inputActions }) {
      const disabled = !sessionId || !inputActions || !conversation;
      const choose = (event) => {
        const files = Array.from(event.target.files || []).filter(isMedia);
        event.target.value = '';
        if (disabled || files.length === 0) return;
        let drafts = [];
        try {
          drafts = conversation.createDrafts(sessionId, files, true);
          const accepted = inputActions.addAttachments(drafts.map((draft) => draft.id));
          if (!accepted) {
            for (const draft of drafts) conversation.releaseDraftAttachment?.(draft.id);
          }
        } catch (error) {
          for (const draft of drafts) conversation.releaseDraftAttachment?.(draft.id);
          console.error('dsh-media-input: failed to add media', error);
        }
      };
      return h('label', {
        className: 'dshMediaInputButton',
        title: '添加音频或视频，直接发送给多模态模型',
        'aria-label': '添加音视频',
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 5, cursor: disabled ? 'not-allowed' : 'pointer',
          border: '0.5px solid var(--dsw-alias-border-l1)', borderRadius: 'var(--dsw-radius-sm)',
          color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-interactive-bg-hover)',
          padding: '4px 8px', font: 'inherit', fontSize: 12, lineHeight: '18px', opacity: disabled ? 0.5 : 1,
          whiteSpace: 'nowrap', userSelect: 'none',
        },
      },
        h('svg', { viewBox: '0 0 20 20', width: 14, height: 14, 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('rect', { x: 2.5, y: 4.5, width: 15, height: 11, rx: 2 }),
          h('path', { d: 'M8.5 7.5l4 2.5-4 2.5z', fill: 'currentColor', stroke: 'none' }),
        ),
        h('span', null, '音视频'),
        h('input', {
          type: 'file', accept: 'audio/*,video/*,.mkv,.flac,.m4a,.webm', multiple: true,
          disabled, onChange: choose, style: { display: 'none' },
        }),
      );
    }

    function MediaDock({ conversation, useInput, inputActions }) {
      const { attachments } = useMediaAttachments(conversation, useInput);
      const [urls, setUrls] = React.useState(new Map());
      const key = attachments.map((attachment) => attachment.id).join('|');
      React.useEffect(() => {
        const next = new Map();
        for (const attachment of attachments) {
          try { next.set(attachment.id, URL.createObjectURL(attachment.file)); } catch {}
        }
        setUrls(next);
        return () => { for (const url of next.values()) URL.revokeObjectURL(url); };
      }, [key]);
      if (attachments.length === 0) return null;
      return h('div', {
        className: 'dshMediaDock',
        style: {
          display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'stretch',
          padding: '6px 2px', maxWidth: '100%',
        },
      }, attachments.map((attachment) => {
        const video = isVideo(attachment.file);
        const url = urls.get(attachment.id);
        return h('div', {
          key: attachment.id,
          style: {
            display: 'flex', alignItems: 'center', gap: 8, maxWidth: '100%',
            border: '0.5px solid var(--dsw-alias-border-l1)', borderRadius: 'var(--dsw-radius-sm)',
            background: 'var(--dsw-alias-bg-base)', padding: 6,
          },
        },
          video && url ? h('video', {
            src: url, controls: true, muted: true, preload: 'metadata', playsInline: true,
            style: { width: 150, maxHeight: 90, display: 'block', borderRadius: 4, background: '#000' },
          }) : null,
          !video && url ? h('audio', {
            src: url, controls: true, preload: 'metadata',
            style: { width: 230, maxWidth: '55vw', display: 'block' },
          }) : null,
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, maxWidth: 170 } },
            h('span', {
              title: attachment.file.name,
              style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
            }, attachment.file.name || (video ? '视频' : '音频')),
            h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 11 } }, formatBytes(attachment.file.size)),
          ),
          h('button', {
            type: 'button', onClick: () => {
              if (inputActions?.removeAttachment?.(attachment.id)) conversation?.releaseDraftAttachment?.(attachment.id);
            },
            title: '移除媒体', 'aria-label': '移除媒体',
            style: { border: 0, background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer', padding: '2px 6px', fontSize: 16, lineHeight: 1 },
          }, '×'),
        );
      }));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const getConversation = () => ctx.get('conversation');
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'dsh-media-input', order: 25, label: '音视频',
        }, (props) => h(MediaButton, { ...props, conversation: getConversation() })));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'dsh-media-input-dock', order: 5, label: '音视频预览',
        }, (props) => h(MediaDock, { ...props, conversation: getConversation() })));
      },
    };
  },
});
