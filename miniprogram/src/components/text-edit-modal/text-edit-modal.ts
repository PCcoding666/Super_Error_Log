Component({
  properties: {
    visible: { type: Boolean, value: false },
    title: { type: String, value: '' },
    value: {
      type: String,
      value: '',
      observer(val: string) {
        this.setData({ draft: val || '', error: '', saving: false });
      },
    },
    hint: { type: String, value: '' },
    maxLength: { type: Number, value: 4000 },
    saving: { type: Boolean, value: false },
    error: { type: String, value: '' },
  },
  data: {
    draft: '',
  },
  methods: {
    onInput(e: WechatMiniprogram.TextareaInput) {
      this.setData({ draft: e.detail.value });
    },
    onCancel() {
      if (this.properties.saving) return;
      this.triggerEvent('close');
    },
    onConfirm() {
      if (this.properties.saving) return;
      this.triggerEvent('save', { text: this.data.draft });
    },
  },
});
