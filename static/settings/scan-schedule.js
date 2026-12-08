
// Daily disk-scan schedule: configures when control plane + manager run heavy du / /system/df walks once per 24h.
function storageScanScheduleCard(initial, time, onUpdated) {
  const current = {
    time: initial?.time || '04:00',
    timezone: initial?.timezone || 'Asia/Shanghai',
    next_run_at: initial?.next_run_at || null,
    window_hours: initial?.window_hours || 2,
  };
  const section = settingsCard('磁盘扫描计划', 'h2');
  const form = element('form', '', 'project-form');
  const windows = element('div', '', 'storage-windows');

  const timeInput = input('time', current.time, { type: 'time', required: true });
  timeInput.value = current.time;
  const timeGroup = element('div');
  timeGroup.append(field('每日触发时间（HH:MM）', timeInput), note('24 小时制本地时间，默认 04:00（北京时间）。'));

  const tzInput = input('timezone', current.timezone, { placeholder: 'Asia/Shanghai', maxLength: 100, required: true });
  const tzListId = 'storage-scan-tz-list';
  tzInput.setAttribute('list', tzListId);
  const tzList = document.createElement('datalist');
  tzList.id = tzListId;
  for (const tz of ['Asia/Shanghai', 'UTC', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London', 'America/New_York', 'America/Los_Angeles']) {
    const opt = document.createElement('option');
    opt.value = tz;
    tzList.append(opt);
  }
  const tzGroup = element('div');
  tzGroup.append(field('时区（IANA 时区）', tzInput), note('默认 Asia/Shanghai（北京时间）。'));
  windows.append(timeGroup, tzGroup);

  const summaryWrap = element('div');
  const renderSummary = state => {
    summaryWrap.replaceChildren(facts([
      ['当前计划', `每日 ${state.time}（${state.timezone}）`],
      ['下一次触发', state.next_run_at ? time(state.next_run_at) : '—'],
    ]));
  };
  renderSummary(current);

  const status = note('');
  status.setAttribute('role', 'status');
  const save = element('button', '保存扫描计划');
  save.type = 'submit';
  form.append(windows, tzList, summaryWrap, status, save);

  const scheduleErrorText = err => {
    const code = err?.code || '';
    const map = {
      invalid_storage_scan_time: '触发时间格式无效，请使用 24 小时制 HH:MM（例如 04:00）。',
      invalid_storage_scan_timezone: '时区无效，请输入有效的 IANA 时区名称（例如 Asia/Shanghai）。',
      invalid_storage_scan_schedule: '扫描计划参数无效，请检查后重试。',
    };
    return map[code] || Object.entries(map).find(([k]) => (err?.message || '').includes(k))?.[1] || readErrorText(err);
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    announceSave(status, '', false);
    save.disabled = true;
    try {
      const next = await api('/api/storage/scan-schedule', 'PUT', {
        time: timeInput.value.trim(),
        timezone: tzInput.value.trim(),
      });
      renderSummary(next);
      onUpdated?.(next);
      announceSave(
        status,
        next?.manager_synced === false
          ? '已保存，manager 当前未应答，恢复连接后将自动同步。'
          : '已保存，控制面与 manager 将按新时间每日扫描一次。',
        false,
      );
    } catch (err) {
      announceSave(status, scheduleErrorText(err), true);
    } finally {
      save.disabled = false;
    }
  });

  section.append(
    note(`控制面与 manager 目录占用（du）、项目电脑工作卷扫描及 Docker 用量采集每 24 小时执行一次，在触发时间起 ${current.window_hours} 小时窗口内错峰完成；白天服务重启不会重复触发扫描。`),
    form,
  );
  return section;
}
