Component({
  properties: {
    message: { type: String, value: '' },
    requestId: { type: String, value: '' },
  },
  methods: {
    onRetry() {
      this.triggerEvent('retry');
    },
  },
});
