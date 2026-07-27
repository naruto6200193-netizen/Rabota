self.onmessage = event => {
  try {
    const raw = event.data;
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error('Файл резервной копии пуст.');
    }
    const backup = JSON.parse(raw);
    self.postMessage({ ok: true, backup });
  } catch (error) {
    self.postMessage({ ok: false, error: error?.message || String(error) });
  }
};