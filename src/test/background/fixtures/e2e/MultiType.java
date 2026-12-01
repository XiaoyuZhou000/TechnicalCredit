package com.example.orders;

import java.util.List;
import java.util.Map;

public class OrderService {
  private final OrderRepository repository;
  private final Map<String, Status> cache;

  public OrderService(OrderRepository repository, Map<String, Status> cache) {
    this.repository = repository;
    this.cache = cache;
  }

  public List<String> openOrders() {
    return repository.findByStatus(Status.OPEN);
  }
}

interface OrderRepository {
  List<String> findByStatus(Status status);
}

enum Status {
  OPEN,
  CLOSED
}
