// 采样聚合入口 — 由 build_samples.py 拆分生成, 请勿手工编辑
import { SAMPLE_LICENSE } from './samples-license.js';
import { SAMPLES_2 } from './samples/oct2.js';
import { SAMPLES_3 } from './samples/oct3.js';
import { SAMPLES_4 } from './samples/oct4.js';
import { SAMPLES_5 } from './samples/oct5.js';
import { SAMPLES_6 } from './samples/oct6.js';

export { SAMPLE_LICENSE };
export const PIANO_SAMPLES = Object.assign({},
  SAMPLES_2,
  SAMPLES_3,
  SAMPLES_4,
  SAMPLES_5,
  SAMPLES_6
);
