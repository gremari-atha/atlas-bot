import type { TransactionAccountItemPayload } from "../types/api.type.js";
import type { ProductList } from "../types/product.type.js";

export function generateItemPayload(
  productList: ProductList[],
  totalPrice: number,
): TransactionAccountItemPayload[] {
  if (productList.length === 0) return [];
  if (productList.length === 1) {
    return [
      {
        product_variant_id: productList[0].id,
        price: totalPrice,
      },
    ];
  }
  const totalGross = productList.reduce((sum, item) => sum + item.price, 0);
  if (totalGross === 0) {
    return productList.map((item, index) => ({
      product_variant_id: item.id,
      price: index === 0 ? totalPrice : 0,
    }));
  }
  let totalFloorPrice = 0;
  const mappedItems = productList.map((item) => {
    const exactPrice = (item.price / totalGross) * totalPrice;
    const floorPrice = Math.floor(exactPrice);
    totalFloorPrice += floorPrice;
    return { id: item.id, floorPrice, remainder: exactPrice - floorPrice };
  });
  const shortfall = totalPrice - totalFloorPrice;
  const sortedItems = [...mappedItems].sort(
    (a, b) => b.remainder - a.remainder,
  );
  for (let i = 0; i < shortfall; i++) {
    sortedItems[i].floorPrice += 1;
  }
  return mappedItems.map((item) => ({
    product_variant_id: item.id,
    price: item.floorPrice,
  }));
}
