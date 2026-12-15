import { describe, expect, it } from "vitest";
import {
  MAX_KEYWORD_LENGTH,
  MAX_KEYWORDS,
  filterPostsByKeywords,
  joinQuery,
  keywordsCacheKey,
  matchesKeywords,
  normalizeKeywords,
  parseKeywords
} from "../src/lib/keywords";

describe("normalizeKeywords", () => {
  it("逗号 / 中文逗号分隔；trim、去前导 #/＃、压缩空白、去空", () => {
    expect(normalizeKeywords(" 胡桃 , ＃kigurumi ,, #胡桃 ")).toEqual(["胡桃", "kigurumi"]);
    expect(normalizeKeywords("  foo   bar ")).toEqual(["foo bar"]);
    expect(normalizeKeywords("胡桃　kigurumi")).toEqual(["胡桃 kigurumi"]);
    expect(normalizeKeywords("## 胡桃")).toEqual(["胡桃"]);
    expect(normalizeKeywords(",, , ， ")).toEqual([]);
    expect(normalizeKeywords("#")).toEqual([]);
    expect(normalizeKeywords(undefined)).toEqual([]);
  });

  it("大小写不敏感去重，保留首次出现的大小写与顺序", () => {
    expect(normalizeKeywords("Cosplay, COSPLAY, 胡桃, cosplay, ＃KIGURUMI, kigurumi")).toEqual([
      "Cosplay",
      "胡桃",
      "KIGURUMI"
    ]);
  });

  it("也接受已拆分的列表（列表元素内带逗号会再拆一次）", () => {
    expect(normalizeKeywords(["#胡桃", "kigurumi, #胡桃", "  "])).toEqual(["胡桃", "kigurumi"]);
    expect(normalizeKeywords([])).toEqual([]);
  });
});

describe("parseKeywords 上限校验", () => {
  it("空 / 全分隔符返回 []", () => {
    expect(parseKeywords("")).toEqual([]);
    expect(parseKeywords(undefined)).toEqual([]);
    expect(parseKeywords(",,， ")).toEqual([]);
  });

  it("归一化去重后 ≤20 个通过；超过 20 个抛 400", () => {
    const twenty = Array.from({ length: MAX_KEYWORDS }, (_, index) => `k${index}`);
    expect(parseKeywords(twenty.join(","))).toHaveLength(MAX_KEYWORDS);
    // 原始 21 个 token 但去重后仍 20 个 → 允许（上限按归一化去重后的列表判断）
    expect(parseKeywords([...twenty, "K0"].join(","))).toHaveLength(MAX_KEYWORDS);
    expect(() => parseKeywords([...twenty, "k20"].join(","))).toThrow(
      `关键词数量不能超过 ${MAX_KEYWORDS} 个`
    );
  });

  it("每个关键词 ≤64 字符（按 Unicode 码点计）；超长抛 400", () => {
    const max = "a".repeat(MAX_KEYWORD_LENGTH);
    expect(parseKeywords(max)).toEqual([max]);
    // 去前导 # 后长度按归一化结果判断
    expect(parseKeywords("#" + max)).toEqual([max]);
    expect(() => parseKeywords("a".repeat(MAX_KEYWORD_LENGTH + 1))).toThrow(
      `关键词长度不能超过 ${MAX_KEYWORD_LENGTH} 个字符`
    );
    // emoji 按字符（码点）计：64 个 emoji 通过，65 个超限
    expect(parseKeywords("😀".repeat(MAX_KEYWORD_LENGTH))).toHaveLength(1);
    expect(() => parseKeywords("😀".repeat(MAX_KEYWORD_LENGTH + 1))).toThrow(
      `关键词长度不能超过 ${MAX_KEYWORD_LENGTH} 个字符`
    );
  });
});

describe("joinQuery", () => {
  it("用户关键词空格追加在基础词后；多关键词全部追加", () => {
    expect(joinQuery("cosplay", ["kigurumi", "胡桃"])).toBe("cosplay kigurumi 胡桃");
    expect(joinQuery("胡桃", ["kigurumi"])).toBe("胡桃 kigurumi");
    expect(joinQuery("#cosplay #原神", ["胡桃", "kigurumi"])).toBe("#cosplay #原神 胡桃 kigurumi");
  });

  it("基础词或关键词为空时只保留非空部分；关键词按归一化口径处理", () => {
    expect(joinQuery(" cosplay ", [])).toBe("cosplay");
    expect(joinQuery("", ["胡桃"])).toBe("胡桃");
    expect(joinQuery("", [])).toBe("");
    expect(joinQuery("cosplay", ["#胡桃", " Kigurumi ", "kigurumi"])).toBe("cosplay 胡桃 Kigurumi");
  });
});

describe("matchesKeywords / filterPostsByKeywords", () => {
  const post = {
    title: "胡桃 cosplay 出图",
    text: "今天的 kigurumi 写真",
    tags: ["#原神", "＃Cosplay"],
    author: "Kigurumi 作者"
  };

  it("匹配 title + text + tags + author，大小写不敏感；tags 去前导 #/＃ 后匹配", () => {
    expect(matchesKeywords(post, [])).toBe(true);
    expect(matchesKeywords(post, ["胡桃"])).toBe(true);
    expect(matchesKeywords(post, ["COSPLAY"])).toBe(true);
    expect(matchesKeywords(post, ["kigurumi"])).toBe(true);
    expect(matchesKeywords(post, ["#KIGURUMI"])).toBe(true);
    expect(matchesKeywords(post, ["原神"])).toBe(true);
    expect(matchesKeywords(post, ["作者"])).toBe(true);
  });

  it("全部关键词 AND；缺一不可", () => {
    expect(matchesKeywords(post, ["胡桃", "kigurumi", "原神", "作者"])).toBe(true);
    expect(matchesKeywords(post, ["胡桃", "missing"])).toBe(false);
    expect(matchesKeywords(post, ["missing"])).toBe(false);
  });

  it("逐字段匹配：不把字段拼成一个串（跨字段不能拼出关键词）", () => {
    const split = { title: "胡桃", text: "kigurumi", tags: [], author: "" };
    expect(matchesKeywords(split, ["胡桃"])).toBe(true);
    expect(matchesKeywords(split, ["kigurumi"])).toBe(true);
    expect(matchesKeywords(split, ["胡桃 kigurumi"])).toBe(false);
  });

  it("tag 只 trim + 去前导 #，不压缩内部空白", () => {
    expect(matchesKeywords({ title: "", text: "", tags: [" #胡桃 "], author: "" }, ["胡桃"])).toBe(true);
    expect(matchesKeywords({ title: "", text: "", tags: ["＃kigurumi"], author: "" }, ["kigurumi"])).toBe(true);
    expect(matchesKeywords({ title: "", text: "", tags: ["cos play"], author: "" }, ["cosplay"])).toBe(false);
  });

  it("filterPostsByKeywords 保持顺序、只丢不命中；空 keywords 全保留", () => {
    const posts = [
      { post_id: "1", title: "胡桃 kigurumi", text: "", tags: [], author: "" },
      { post_id: "2", title: "胡桃", text: "", tags: [], author: "" },
      { post_id: "3", title: "", text: "kigurumi", tags: ["#胡桃"], author: "" }
    ];
    expect(filterPostsByKeywords(posts, ["胡桃", "kigurumi"]).map((item) => item.post_id)).toEqual([
      "1",
      "3"
    ]);
    expect(filterPostsByKeywords(posts, ["#胡桃", "＃KIGURUMI"]).map((item) => item.post_id)).toEqual([
      "1",
      "3"
    ]);
    const kept = filterPostsByKeywords(posts, []);
    expect(kept).toEqual(posts);
    expect(kept).not.toBe(posts);
  });
});

describe("keywordsCacheKey", () => {
  it("归一化后按 ASCII 逗号 join；无关键词为空串", () => {
    expect(keywordsCacheKey(undefined)).toBe("");
    expect(keywordsCacheKey([])).toBe("");
    expect(keywordsCacheKey([" #Cosplay ", "cosplay", "胡桃"])).toBe("Cosplay,胡桃");
    expect(keywordsCacheKey("＃胡桃, Kigurumi,,kigurumi")).toBe("胡桃,Kigurumi");
  });
});
