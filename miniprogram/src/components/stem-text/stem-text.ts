import { parseStemBlocks, type StemBlock } from '../../lib/markdownMath';

Component({
  properties: {
    text: {
      type: String,
      value: '',
      observer(val: string) {
        this.setData({ blocks: parseStemBlocks(val || '') });
      },
    },
  },
  data: {
    blocks: [] as StemBlock[],
  },
});
