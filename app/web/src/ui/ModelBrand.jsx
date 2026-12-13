import React from "react";
import aws from "../assets/model-brands/aws-color.svg";
import azure from "../assets/model-brands/azure-color.svg";
import azureai from "../assets/model-brands/azureai-color.svg";
import baichuan from "../assets/model-brands/baichuan-color.svg";
import bedrock from "../assets/model-brands/bedrock-color.svg";
import claude from "../assets/model-brands/claude-color.svg";
import cloudflare from "../assets/model-brands/cloudflare-color.svg";
import cohere from "../assets/model-brands/cohere-color.svg";
import deepseek from "../assets/model-brands/deepseek-color.svg";
import doubao from "../assets/model-brands/doubao-color.svg";
import fireworks from "../assets/model-brands/fireworks-color.svg";
import gemini from "../assets/model-brands/gemini-color.svg";
import grok from "../assets/model-brands/grok.svg";
import groq from "../assets/model-brands/groq.svg";
import hunyuan from "../assets/model-brands/hunyuan-color.svg";
import lmstudio from "../assets/model-brands/lmstudio.svg";
import meta from "../assets/model-brands/meta-color.svg";
import minimax from "../assets/model-brands/minimax-color.svg";
import mistral from "../assets/model-brands/mistral-color.svg";
import moonshot from "../assets/model-brands/moonshot.svg";
import nvidia from "../assets/model-brands/nvidia-color.svg";
import ollama from "../assets/model-brands/ollama.svg";
import openai from "../assets/model-brands/openai.svg";
import openrouter from "../assets/model-brands/openrouter-color.svg";
import perplexity from "../assets/model-brands/perplexity-color.svg";
import qwen from "../assets/model-brands/qwen-color.svg";
import siliconcloud from "../assets/model-brands/siliconcloud-color.svg";
import spark from "../assets/model-brands/spark-color.svg";
import stepfun from "../assets/model-brands/stepfun-color.svg";
import together from "../assets/model-brands/together-color.svg";
import vertexai from "../assets/model-brands/vertexai-color.svg";
import wenxin from "../assets/model-brands/wenxin-color.svg";
import workersai from "../assets/model-brands/workersai-color.svg";
import yi from "../assets/model-brands/yi-color.svg";
import zhipu from "../assets/model-brands/zhipu-color.svg";
import { brandPath } from "./brandPaths.js";

// The app's one set of brand marks (lobe-icons, MIT: src/assets/model-brands/), by brand (src/ui/modelBrands.js BRANDS),
// bundled with the page: no mark is ever fetched from another site. A brand lobe-icons draws in colour is an image of its
// colour file, except AWS and Yi: a coloured arrow or dot, but the letters are currentColor, black in a picture even on a
// dark menu. Like the single-colour files they serve as masks, so the whole mark takes the text's colour. Never inlined
// into the page; only a brand of this fixed table ever names a file.
const MARKS = Object.freeze({
  aws: { src: aws, colour: false },
  azure: { src: azure, colour: true },
  azureai: { src: azureai, colour: true },
  baichuan: { src: baichuan, colour: true },
  bedrock: { src: bedrock, colour: true },
  claude: { src: claude, colour: true },
  cloudflare: { src: cloudflare, colour: true },
  cohere: { src: cohere, colour: true },
  deepseek: { src: deepseek, colour: true },
  doubao: { src: doubao, colour: true },
  fireworks: { src: fireworks, colour: true },
  gemini: { src: gemini, colour: true },
  grok: { src: grok, colour: false },
  groq: { src: groq, colour: false },
  hunyuan: { src: hunyuan, colour: true },
  lmstudio: { src: lmstudio, colour: false },
  meta: { src: meta, colour: true },
  minimax: { src: minimax, colour: true },
  mistral: { src: mistral, colour: true },
  moonshot: { src: moonshot, colour: false },
  nvidia: { src: nvidia, colour: true },
  ollama: { src: ollama, colour: false },
  openai: { src: openai, colour: false },
  openrouter: { src: openrouter, colour: true },
  perplexity: { src: perplexity, colour: true },
  qwen: { src: qwen, colour: true },
  siliconcloud: { src: siliconcloud, colour: true },
  spark: { src: spark, colour: true },
  stepfun: { src: stepfun, colour: true },
  together: { src: together, colour: true },
  vertexai: { src: vertexai, colour: true },
  wenxin: { src: wenxin, colour: true },
  workersai: { src: workersai, colour: true },
  yi: { src: yi, colour: false },
  zhipu: { src: zhipu, colour: true },
});

/**
 * A brand's mark for the owner's model selector (a provider's or a model's): a colour file as its picture (`iconUrl`, the same bundled file
 * as here); a single-colour one as its silhouette (`mark`, src/ui/brandPaths.js), which the selector fills in the text's colour — as a
 * picture it would stay black on a dark menu. → {iconUrl} | {mark} | null (no brand, or none of its own).
 */
export function brandIcon(brand) {
  const mark = typeof brand === "string" && Object.hasOwn(MARKS, brand) ? MARKS[brand] : null;
  if (!mark) return null;
  if (mark.colour) return { iconUrl: mark.src };
  const path = brandPath(brand);
  return path ? { mark: path } : null;
}

/**
 * A model's brand mark (decorative), `size` px square: the brand's own, or — no brand, or one without a mark — a plain
 * outlined chip. `className` is added to its own (`model-brand`), for where it stands.
 */
export function ModelBrand({ brand, size = 16, className = "" }) {
  const mark = typeof brand === "string" && Object.hasOwn(MARKS, brand) ? MARKS[brand] : null;
  const classes = className ? `model-brand ${className}` : "model-brand";
  const box = { width: size, height: size };
  if (!mark) {
    return (
      <svg className={classes} data-brand="generic" style={box} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" aria-hidden="true">
        <rect x="4" y="4" width="8" height="8" rx="1.75" />
        <path d="M6.5 1.75V4M9.5 1.75V4M6.5 12v2.25M9.5 12v2.25M1.75 6.5H4M1.75 9.5H4M12 6.5h2.25M12 9.5h2.25" />
      </svg>
    );
  }
  if (mark.colour) return <img className={classes} data-brand={brand} src={mark.src} alt="" style={box} draggable={false} decoding="async" />;
  const image = `url("${mark.src}")`;
  return <span className={classes} data-brand={brand} aria-hidden="true" style={{ ...box, WebkitMaskImage: image, maskImage: image }} />;
}
