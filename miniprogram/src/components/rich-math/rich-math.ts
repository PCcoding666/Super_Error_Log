import { parseMarkdownBlocks, type MarkdownBlock } from '../../lib/markdownMath';

Component({
  properties: {
    text: {
      type: String,
      value: '',
      observer(val: string) {
        this.setData({ blocks: parseMarkdownBlocks(val || '') });
      },
    },
    inline: { type: Boolean, value: false },
  },
  data: {
    blocks: [] as MarkdownBlock[],
  },
});
