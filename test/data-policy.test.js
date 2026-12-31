"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { validate } = require("../lib/scan/validate");

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "standards-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, v) => {
    const dst = path.join(root, file);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, typeof v === "string" ? v : JSON.stringify(v));
  };
  put("src/main/java/demo/App.java", "package demo; class App {}");
  put(
    "src/main/java/demo/OrderMapper.java",
    "package demo; @Mapper public interface OrderMapper {}",
  );
  const scan = () => validate(root);
  const xml = (text, dir = "src/main/resources") =>
    put(
      dir + "/mapper/sales/OrderMapper.xml",
      '<mapper namespace="demo.OrderMapper">' + text + "</mapper>",
    );
  const contract = (tenant, deletion, extra = {}) => ({
    schemaVersion: 1,
    contractKind: "crud",
    module: "sales",
    entity: { name: "Order", table: "APP_ORDER" },
    dataPolicy: { tenant, deletion },
    ...extra,
  });
  return { put, xml, contract, scan };
}
const file = "docs/contracts/order.contract.json";
const helpers = (items) =>
  items.issues
    .filter(
      (x) => ["B7", "B17", "B18"].includes(x.rule) && x.severity === "error",
    )
    .map((x) => x.rule);

test("四种独立策略，隔离、更新和删除不能靠可选条件证明", (t) => {
  const { put, xml, contract, scan } = setup(t);
  for (const tenant of ["none", "company"])
    for (const deletion of ["physical", "soft"]) {
      put(file, contract(tenant, deletion));
      const org =
        tenant === "company" ? " AND t.COMPANY_ID = #{companyId}" : "";
      const filter = org.replace("t.", "");
      const active = deletion === "soft" ? " AND DELETE_FLAG = 1" : "";
      const read =
        '<select id="list">SELECT t.ID FROM APP_ORDER t <where> t.ID = #{id}' +
        org +
        '<if test="name != null"> AND t.NAME=#{name}</if></where></select>';
      const update =
        '<update id="updateAtomic">UPDATE APP_ORDER SET NAME=#{name} WHERE ID=#{entity.id}' +
        filter +
        active +
        " AND REVISION=#{expectedRevision}</update>";
      const del =
        '<delete id="physicalDeleteAtomic">DELETE FROM APP_ORDER WHERE ID=#{entity.id}' +
        filter +
        " AND REVISION=#{entity.revision}</delete>";
      xml(read + update + (active ? "" : del));
      assert.deepEqual(scan().issues, []);
      xml(update.replace(" AND REVISION=#{expectedRevision}", ""));
      assert.ok(helpers(scan()).includes("B18"));
      xml(del);
      assert.deepEqual(helpers(scan()), active ? ["B17"] : []);
      xml(del.replace(" AND REVISION=#{entity.revision}", ""));
      assert.ok(helpers(scan()).includes("B17"));
      if (org) {
        for (const substitute of [
          "",
          "/* AND COMPANY_ID = #{companyId} */",
          '<if test="key != null">' + org + "</if>",
          org + " OR 1=1",
          " AND t.COMPANY_ID = #{otherId}",
        ]) {
          xml(read.replace(org, substitute));
          assert.deepEqual(helpers(scan()), ["B7"]);
        }
        xml(update.replace(filter, ""));
        assert.ok(helpers(scan()).includes("B18"));
      }
      if (active) {
        xml(update.replace(active, ""));
        assert.ok(helpers(scan()).includes("B18"));
      }
      xml('<delete id="clear">DELETE FROM APP_ORDER</delete>');
      assert.ok(helpers(scan()).includes("B18"));
    }
});
test("显式目录覆盖默认目录，冲突、空策略、非法路径与缺少契约不得判定为已完成", (t) => {
  const { put, xml, contract, scan } = setup(t);
  const folder = "service/src/main/resources";
  const src = contract("none", "physical", {
    output: { serviceResources: folder },
  });
  const name = "billing/docs/orders.json";
  put(".wl-skills-bd/catalog.config.json", {
    modules: { sales: { contractRoots: ["billing/docs"] } },
  });
  put(file, { ...src, dataPolicy: { tenant: "company", deletion: "soft" } });
  xml(
    '<delete id="physicalDeleteAtomic">DELETE FROM APP_ORDER WHERE ID=#{entity.id} AND REVISION=#{entity.revision}</delete>',
    folder,
  );
  assert.equal(scan().status, "partial");
  put(name, src);
  assert.equal(scan().ok, true);
  put("billing/docs/ref.json", {
    ...src,
    dataPolicy: { tenant: "company", deletion: "soft" },
  });
  assert.equal(scan().status, "partial");
  put("billing/docs/ref.json", { title: "接口文档" });
  for (const bad of [
    "{",
    { ...src, dataPolicy: null },
    { ...src, output: { serviceResources: "../etc" } },
  ]) {
    put(name, bad);
    assert.equal(scan().status, "partial");
  }
  put(name, src);
  put(".wl-skills-bd/catalog.config.json", {
    modules: { sales: { contractRoots: ["../elsewhere"] } },
  });
  assert.equal(scan().ok, false);
});
test("普通工程不要求额外安装，契约不扩散到同名但位于另一模块的 Mapper", (t) => {
  const { put, xml, contract, scan } = setup(t);
  const select =
    '<select id="get">SELECT ID FROM APP_ORDER WHERE ID=#{id}</select>';
  xml(select, "other/src/main/resources");
  assert.equal(scan().ok, true);
  put(file, contract("company", "soft"));
  assert.equal(scan().ok, true);
  xml(select);
  assert.deepEqual(helpers(scan()), ["B7"]);
});
