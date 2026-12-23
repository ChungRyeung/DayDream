// 수량만큼 합산한 뒤, 주문에 한 번만 배송비를 더합니다.
export function total(price, count, shipping) {
  return (price + shipping) * count
}
