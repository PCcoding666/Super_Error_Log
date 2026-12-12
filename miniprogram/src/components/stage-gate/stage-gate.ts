import { api } from '../../lib/api';

Component({
  data: {
    busy: false,
    error: '',
  },
  methods: {
    async onChoose(event: WechatMiniprogram.TouchEvent) {
      const grade = String(event.currentTarget.dataset.grade || '');
      if (!grade || this.data.busy) return;
      this.setData({ busy: true, error: '' });
      try {
        await api.grade(grade);
        this.triggerEvent('chosen', { grade });
      } catch (caught) {
        this.setData({ error: caught instanceof Error ? caught.message : '没保存成功' });
      } finally {
        this.setData({ busy: false });
      }
    },
  },
});
