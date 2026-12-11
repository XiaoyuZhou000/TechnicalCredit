package app;

import domain.Order;
import domain.OrderRepository;
import java.util.List;

public class OrderService {
  private final OrderRepository repository;

  public OrderService(OrderRepository repository) {
    this.repository = repository;
  }

  public List<Order> open() {
    return repository.findOpen();
  }
}

class OrderAudit {
  int checked(Order order) {
    return order.lineCount();
  }
}
